import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { CLOUD_CHAT_PROVIDER, hasActiveCloudSubscription, type CloudChatModel } from "../shared/cloud-models.js";
import type { CloudModelsClient } from "./cloud-models.js";

export async function syncCloudChatProvider(runtime: ModelRuntime, cloud: CloudModelsClient): Promise<void> {
  const funding = await cloud.chatFunding();
  const plan = funding === "subscription" ? (await cloud.subscription().catch(() => null))?.window_subscription : undefined;
  const models = funding === "wallet" ? await cloud.walletModels().catch(() => []) :
    plan && hasActiveCloudSubscription(plan) ? plan.models : [];
  if (await cloud.chatFunding() === funding) registerCloudChatProvider(runtime, cloud, models);
}

export function registerCloudChatProvider(runtime: ModelRuntime, cloud: CloudModelsClient, models: readonly CloudChatModel[]): void {
  const configured = runtime.getRegisteredProviderConfig(CLOUD_CHAT_PROVIDER);
  if (!models.length) {
    if (configured) runtime.unregisterProvider(CLOUD_CHAT_PROVIDER);
    return;
  }
  const catalog = models.map((model) => {
    // Some relay catalogs omit limits. Keep local compaction and output budgets conservative.
    const { context_window: context, max_output_tokens: output } = model;
    const contextWindow = context && Number.isSafeInteger(context) && context > 0 ? context : 16_384;
    const maxTokens = output && Number.isSafeInteger(output) && output > 0 ? output : 2_048;
    return {
      id: model.id,
      name: model.multiplier === undefined ? model.id : `${model.id} · ×${model.multiplier}`,
      input: ["text" as const],
      reasoning: false,
      contextWindow,
      maxTokens: Math.min(maxTokens, contextWindow),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: { supportsStore: false, supportsDeveloperRole: false, maxTokensField: "max_completion_tokens" as const },
    };
  });
  if (JSON.stringify(configured?.models) === JSON.stringify(catalog)) return;
  runtime.registerProvider(CLOUD_CHAT_PROVIDER, {
    name: "OhMyGame Cloud",
    // Pi requires a configured provider key and URL. The managed handler supplies both at dispatch.
    baseUrl: "https://api.ohmygame.ai/v1",
    apiKey: "ohmygame-managed",
    api: "openai-completions",
    models: catalog,
    streamSimple(model, context, options) {
      const events = createAssistantMessageEventStream();
      void (async () => {
        const relay = await cloud.chatRelay(model.id, options?.signal);
        try {
          let relayMessage: string | undefined;
          const request = streamSimple({ ...model, api: "openai-completions", baseUrl: relay.baseUrl }, context, {
            ...options,
            apiKey: relay.apiKey,
            signal: relay.signal,
            maxRetries: 0,
            fetch: async (input, init) => {
              const response = await (options?.fetch ?? fetch)(input, { ...init, redirect: "error" });
              const limit = response.headers.get("x-subscription-limit");
              if (response.status === 401) {
                relay.invalidateCredential();
                relayMessage = "The Cloud key is no longer valid. Try again to get a new key.";
              } else if (relay.funding === "subscription" && response.status === 429 && (limit === "five_hour" || limit === "weekly")) {
                const retryAfter = Number(response.headers.get("retry-after"));
                const window = limit === "five_hour" ? "5-hour" : "weekly";
                const reset = retryAfter > 0 ? ` Resets in ${Math.ceil(retryAfter / 60)} min.` : "";
                relayMessage = `Subscription ${window} limit reached.${reset}`;
              }
              return response;
            },
          });
          for await (const event of request) {
            if (event.type === "error" && relayMessage) event.error.errorMessage = relayMessage;
            events.push(event);
          }
          events.end(await request.result());
        } finally {
          relay.finished();
        }
      })().catch(() => {
        const reason = options?.signal?.aborted ? "aborted" : "error";
        const error: AssistantMessage = {
          role: "assistant", api: model.api, provider: model.provider, model: model.id,
          content: [], stopReason: reason, timestamp: Date.now(),
          usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          errorMessage: reason === "aborted" ? "Request cancelled." : "OhMyGame Cloud model is unavailable. Check the funding source in Settings → Billing and try again.",
        };
        events.push({ type: "error", reason, error });
        events.end(error);
      });
      return events;
    },
  });
}
