import { TEST_GLB } from "./model3d-fixture.js";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/daemon/app.js";
import { CloudModelsClient } from "../src/daemon/cloud-models.js";
import { syncCloudChatProvider } from "../src/daemon/cloud-chat.js";
import { CloudFundingSettings } from "../src/daemon/cloud-funding-settings.js";
import { BUILTIN_CLOUD_CATALOG, CLOUD_CHAT_PROVIDER, HYPER3D_CONNECTION_ID, HYPER3D_DEFAULT_TIER, type CloudQuotaSnapshot } from "../src/shared/cloud-models.js";
import { accountCloudState, canAffordCloudModel, cloudQuotaSummary, quotaResetTime, CloudQuotaDetails, CloudQuotaStatus } from "../src/renderer/cloud-quota.js";
import { ToolRunner } from "../src/daemon/tools.js";
import { ProjectManager } from "../src/daemon/projects.js";
import { createAgentTools } from "../src/daemon/agent-tools.js";
import { canvasReference, generateOnCanvas, TINY_PNG } from "./canvas-generation.js";

const MODEL = { provider: HYPER3D_CONNECTION_ID, id: HYPER3D_DEFAULT_TIER };
const CLOUD_MODEL_IDS = BUILTIN_CLOUD_CATALOG.models.map((model) => model.id);
const generation = { model: MODEL, images: [{ mediaType: "image/png" as const, data: "aW1hZ2U=" }] };
const headers = { authorization: "Bearer daemon-token" };
async function generate(app: ReturnType<typeof createApp>, { model }: { model: typeof MODEL }) {
  return generateOnCanvas(app, "model-3d", async (projectId) => ({ model, images: [await canvasReference(app, projectId, TINY_PNG, headers)] }), { headers });
}
function quotas(userId = "user-1", remaining = 5): CloudQuotaSnapshot {
  const balance = { limit: 5, used: 5 - remaining, reserved: 0, remaining, resetsAt: "2026-10-11T16:00:00.000Z" };
  return { userId, fetchedAt: new Date().toISOString(), quotas: [{ key: "hyper3d-models", provider: HYPER3D_CONNECTION_ID, capability: "3d", unit: "models",
    availability: remaining === 0 ? "personal_exhausted" : "ready", personal: balance }] };
}
function remote(remaining = 5) {
  return vi.fn<typeof fetch>(async (url, init) => {
    const route = new URL(String(url)).pathname;
    const authorization = (init?.headers as Record<string, string>).authorization;
    expect(new URL(String(url)).origin).toBe("https://cloud.example");
    expect(init?.redirect).toBe("error");
    const userId = authorization?.endsWith("token-2") ? "user-2" : "user-1";
    if (route === "/v1/cloud/catalog") return Response.json(BUILTIN_CLOUD_CATALOG);
    if (route === "/v1/me/quotas") return Response.json(quotas(userId, remaining));
    if (route === "/v1/cloud/3d/jobs") return Response.json({ id: "job-1", provider: HYPER3D_CONNECTION_ID, modelId: MODEL.id, status: "running", pollAfterMs: 1 });
    if (route === "/v1/cloud/jobs/job-1") return Response.json({ id: "job-1", provider: HYPER3D_CONNECTION_ID, modelId: MODEL.id, status: "succeeded", pollAfterMs: 5000 });
    if (route === "/v1/cloud/jobs/job-1/result") return new Response(new Uint8Array(TEST_GLB));
    if (route === "/v1/cloud/jobs") return Response.json([]);
    throw new Error(`Unexpected route ${route}`);
  });
}
const directories: string[] = [], apps: ReturnType<typeof createApp>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});
async function fixture(cloudFetch = remote()) {
  const directory = await mkdtemp(path.join(tmpdir(), "ohmygame-free-cloud-")); directories.push(directory);
  const runtime = await ModelRuntime.create({ authPath: path.join(directory, "auth.json"), modelsPath: path.join(directory, "models.json"), modelsStorePath: path.join(directory, "catalog.json"), allowModelNetwork: false });
  const app = createApp({ dataDirectory: directory, piAgentDirectory: directory, cloudApiUrl: "https://cloud.example", cloudFetch, accessToken: "daemon-token", createModelRuntime: async () => runtime }); apps.push(app);
  const request = (url: string, method: "GET" | "PUT" | "PATCH" = "GET", body?: unknown) => app.inject({ method, url,
    headers: { authorization: "Bearer daemon-token", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}) });
  return { app, directory, cloudFetch, request, runtime };
}
describe("desktop free cloud connection", () => {
  it("keeps account and API-key models together, and gates both with a persistent Hyper3D switch", async () => {
    const { app, request, cloudFetch, directory } = await fixture();
    const enabledUrl = "/settings/models/providers/hyper3d/enabled";
    // The brand switch is available before either connection is configured.
    expect((await request(enabledUrl, "PATCH", { enabled: false })).statusCode).toBe(200);
    await request("/cloud/session", "PUT", { accessToken: "account-token-1", userId: "user-1" });
    await request("/settings/models/providers/hyper3d", "PUT", { apiKey: "own-hyper3d-key" });
    expect((await request("/model3d-models/catalog")).json().models).toEqual([]);
    await request(enabledUrl, "PATCH", { enabled: true });
    const models = (await request("/model3d-models/catalog")).json().models;
    expect(models).toContainEqual(expect.objectContaining({ ...MODEL, providerName: "Hyper3D · Free" }));
    expect(models).toContainEqual(expect.objectContaining({ provider: "hyper3d", id: "Gen-2.5-Medium", providerName: "Hyper3D · API key" }));
    // A visibility change belongs only to the selected allowance source.
    await request(`/settings/models/providers/${MODEL.provider}/models/visibility`, "PUT", { ids: CLOUD_MODEL_IDS, visible: false });
    expect((await request("/model3d-models/catalog")).json().models.every((model: { provider: string }) => model.provider === "hyper3d")).toBe(true);
    await request(`/settings/models/providers/${MODEL.provider}/models/visibility`, "PUT", { ids: CLOUD_MODEL_IDS, visible: true });
    await request(`/settings/models/providers/${MODEL.provider}/enabled`, "PATCH", { enabled: false });
    expect((await request("/settings/providers")).json().filter((provider: { id: string }) => ["hyper3d", MODEL.provider].includes(provider.id)).every((provider: { enabled: boolean }) => !provider.enabled)).toBe(true);
    cloudFetch.mockClear();
    expect(await (await generate(app, generation)).finished()).toMatchObject({ status: "failed" });
    expect(cloudFetch).not.toHaveBeenCalled();
    const preferences = JSON.parse(await readFile(path.join(directory, "model-visibility.json"), "utf8"));
    expect(preferences.disabled).toEqual(expect.arrayContaining(["hyper3d", MODEL.provider]));
    // Removing the key neither signs out nor re-enables the brand.
    expect((await app.inject({ method: "DELETE", url: "/settings/models/providers/hyper3d", headers: { authorization: "Bearer daemon-token" } })).statusCode).toBe(204);
    expect((await request("/model3d-models/catalog")).json().models).toEqual([]);
    await request(enabledUrl, "PATCH", { enabled: true });
    expect((await request("/model3d-models/catalog")).json().models).toHaveLength(10);
    expect((await request("/model3d-models/catalog")).json().models).toContainEqual(expect.objectContaining(MODEL));
  });
  it("shows the cloud's disabled-provider explanation in the account's connection", async () => {
    const base = remote();
    const message = "Hyper3D free generation has not been enabled yet.";
    const client = new CloudModelsClient("https://cloud.example", async (url, init) => {
      if (String(url).endsWith("/quotas")) {
        const snapshot = quotas();
        const quota = snapshot.quotas[0]!;
        return Response.json({ ...snapshot, quotas: [{ ...quota, availability: "unavailable", message,
          personal: { ...quota.personal, limit: null, remaining: null } }] });
      }
      return base(url, init);
    });
    await client.setSession({ accessToken: "account-token-1", userId: "user-1" });
    const connection = client.connection(MODEL.provider);
    expect(connection).toMatchObject({ availability: "unavailable", message });
    expect(cloudQuotaSummary(connection)).toBe(message);
    expect((await client.catalog()).models).toEqual([]);
  });

  it("reuses a verified allowance for unchanged auth heartbeats but refreshes it explicitly", async () => {
    const request = remote();
    const client = new CloudModelsClient("https://cloud.example", request);
    const session = { accessToken: "account-token-1", userId: "user-1" };
    await client.setSession(session);
    expect(request).toHaveBeenCalledTimes(2);
    await client.setSession(session);
    expect(request).toHaveBeenCalledTimes(2);
    await client.quotas();
    expect(request).toHaveBeenCalledTimes(4);
  });
  it("loads subscription independently, joins concurrent reads and refreshes on demand", async () => {
    const base = remote();
    const subscription = vi.fn(async () => Response.json({
      data: { window_subscription: { active: true, plan_title: "Plus", models: [] } },
    }));
    const client = new CloudModelsClient("https://cloud.example", (url, init) =>
      String(url).endsWith("/api/billing/subscription") ? subscription() : base(url, init));
    await client.setSession({ accessToken: "account-token-1", userId: "user-1" });
    expect(subscription).not.toHaveBeenCalled();
    const snapshots = await Promise.all([client.subscription(), client.subscription()]);
    expect(snapshots).toEqual(Array(2).fill({ window_subscription: { active: true, plan_title: "Plus", models: [] } }));
    await client.subscription();
    expect(subscription).toHaveBeenCalledTimes(1);
    await client.subscription(true);
    expect(subscription).toHaveBeenCalledTimes(2);
    expect(base).toHaveBeenCalledTimes(2);
    await client.setSession({ accessToken: "account-token-2", userId: "user-2" });
    expect(await client.subscription(false, "user-1")).toBeNull();
    await client.subscription(false, "user-2");
    expect(subscription).toHaveBeenCalledTimes(3);
  });

  it("serves the provider snapshot while cloud verification is still pending", async () => {
    const request = vi.fn<typeof fetch>(async (_url, init) => new Promise<Response>((resolve) => {
      init?.signal?.addEventListener("abort", () => resolve(Response.json({})), { once: true });
    }));
    const client = new CloudModelsClient("https://cloud.example", request);
    const verifying = client.setSession({ accessToken: "account-token-1", userId: "user-1" });
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(client.providersSnapshot(() => true)).toContainEqual(expect.objectContaining({
      id: HYPER3D_CONNECTION_ID,
      configured: false,
      status: "not_configured",
    }));
    await client.setSession(null);
    await verifying;
  });
  it("waits for the server's next status check rather than polling through its backoff", async () => {
    const base = remote();
    const request = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith("/3d/jobs")) return Response.json({ id: "job-1", provider: MODEL.provider, modelId: MODEL.id, status: "running", pollAfterMs: 120_000 });
      return base(url, init);
    });
    const wait = vi.fn(async (_milliseconds: number, _signal: AbortSignal) => {});
    const client = new CloudModelsClient("https://cloud.example", request, wait);
    await client.setSession({ accessToken: "account-token-1", userId: "user-1" });
    await expect(client.generate(generation)).resolves.toMatchObject({ requestId: "job-1" });
    expect(wait.mock.calls[0]?.[0]).toBe(120_000);
  });
  it("routes manual and agent generation through the same account-metered connection", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ohmygame-cloud-agent-")); directories.push(directory);
    const request = remote();
    const client = new CloudModelsClient("https://cloud.example", request, async () => {});
    await client.setSession({ accessToken: "account-token-1", userId: "user-1" });
    const runner = new ToolRunner(directory, { generate: async () => { throw new Error("Unexpected image generation"); } }, client);
    const projects = new ProjectManager(directory);
    await Promise.all([runner.load(), projects.load()]);
    const project = await projects.create("Cloud test");
    await projects.addGeneratedAsset(project.id, "source.png", Buffer.from("source image"));
    const manual = await runner.run("image-to-3d", generation);
    expect(manual.files[0]!.mediaType).toBe("model/gltf-binary");
    const agent = createAgentTools(project, runner, projects).find((tool) => tool.name === "generate_3d_asset")!;
    const result = await agent.execute("agent-call", { imagePath: ".ohmygame/media/generated/source.png", model: MODEL }, undefined, undefined, {} as never);
    expect(result.details).toMatchObject({ artifact: { type: "model" } });
    const calls = request.mock.calls.filter(([url]) => String(url).endsWith("/3d/jobs"));
    expect(calls).toHaveLength(2);
    for (const [, init] of calls) expect((init?.headers as Record<string, string>).authorization).toBe("Bearer account-token-1");
  });
  it("lists Hyper3D before login, activates after verification, preserves an exhausted model, and clears tokens on logout", async () => {
    const { app, request, cloudFetch, directory } = await fixture(remote(0));
    expect((await app.inject("/cloud/quotas")).statusCode).toBe(401);
    expect((await request("/settings/providers")).json()).toContainEqual(expect.objectContaining({ id: HYPER3D_CONNECTION_ID, managed: "free_cloud", configured: false, methods: [], cloud: { availability: "sign_in_required" } }));
    const beforeLoginModels = await request(`/settings/models/providers/${HYPER3D_CONNECTION_ID}/models`);
    expect(beforeLoginModels.statusCode).toBe(200);
    expect(beforeLoginModels.json().models).toEqual([]);
    expect((await request("/model3d-models/catalog")).json().models).toEqual([]);
    expect(cloudFetch).not.toHaveBeenCalled();
    expect((await request("/cloud/session", "PUT", { accessToken: "account-token-1", userId: "user-1" })).statusCode).toBe(204);
    const catalog = (await request("/model3d-models/catalog")).json();
    expect(catalog.models).toContainEqual(expect.objectContaining(MODEL));
    expect(catalog.providers[0].cloud.availability).toBe("personal_exhausted");
    expect((await request("/model3d-models/default", "PUT", MODEL)).statusCode).toBe(204);
    const modelsPath = `/settings/models/providers/${MODEL.provider}/models`;
    expect((await request(modelsPath)).json()).toMatchObject({ canAddCustomModel: false, models: expect.arrayContaining([expect.objectContaining({ id: MODEL.id, source: "cloud", custom: false, description: expect.stringContaining("0.5 credits") })]) });
    expect((await request(`${modelsPath}/${MODEL.id}`, "PUT", { id: MODEL.id, settings: { tier: "Gen-2.5-High" } })).statusCode).toBe(400);
    expect((await request(`${modelsPath}/visibility`, "PUT", { ids: CLOUD_MODEL_IDS, visible: false })).statusCode).toBe(200);
    expect((await request("/model3d-models/catalog")).json().models).toEqual([]);
    expect((await request(`${modelsPath}/visibility`, "PUT", { ids: CLOUD_MODEL_IDS, visible: true })).statusCode).toBe(200);
    expect((await request(`/settings/models/providers/${MODEL.provider}/enabled`, "PATCH", { enabled: false })).statusCode).toBe(200);
    expect((await request("/model3d-models/catalog")).json()).toMatchObject({ models: [], defaultModel: MODEL });
    await request("/cloud/session", "PUT", null);
    expect((await request("/cloud/quotas")).json()).toBeNull();
    expect((await request("/settings/providers")).json()).toContainEqual(expect.objectContaining({ id: MODEL.provider, enabled: false, configured: false }));
    const contents = await allFiles(directory);
    expect(contents.join("\n")).not.toContain("account-token-1");
  });
  it("checks the returned cloud identity and discards stale responses during an account switch", async () => {
    let finishFirst!: (response: Response) => void;
    const base = remote();
    const request = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith("/quotas") && (init?.headers as Record<string, string>).authorization.endsWith("token-1")) return new Promise<Response>((resolve) => { finishFirst = resolve; });
      return base(url, init);
    });
    const client = new CloudModelsClient("https://cloud.example", request);
    const first = client.setSession({ accessToken: "account-token-1", userId: "user-1" });
    await client.setSession({ accessToken: "account-token-2", userId: "user-2" });
    finishFirst(Response.json(quotas("user-1", 0))); await first;
    expect((await client.quotas())?.userId).toBe("user-2");
    await client.setSession({ accessToken: "wrong-token", userId: "forged-user" });
    expect(client.connection(MODEL.provider).availability).toBe("sign_in_required");
    expect((await client.catalog()).models).toEqual([]);
  });
  it("returns the conversation catalog while the subscription service is still pending", async () => {
    const base = remote();
    let finish!: (result: Response) => void;
    const pending = new Promise<Response>((resolve) => { finish = resolve; });
    const { request } = await fixture(vi.fn(async (url, init) =>
      String(url).endsWith("/api/billing/subscription") ? pending : base(url, init)));
    await request("/cloud/session", "PUT", { accessToken: "account-token-1", userId: "user-1" });
    const catalog = await request("/models?runtimes=1");
    expect(catalog.json().loadingProviders).toContain(CLOUD_CHAT_PROVIDER);
    finish(Response.json({ data: { window_subscription: { active: true, models: [{ id: "chat-model", multiplier: "2" }] } } }));
    await vi.waitFor(async () => {
      const ready = await request("/models?runtimes=1");
      expect(ready.json().models).toContainEqual(expect.objectContaining({ provider: CLOUD_CHAT_PROVIDER, id: "chat-model" }));
      expect(ready.json().textDefaultModel?.provider).not.toBe(CLOUD_CHAT_PROVIDER);
    });
  });
  it("uses managed chat credentials only for subscribed models and cancels them on logout", async () => {
    const base = remote();
    let expiresAt: number | undefined;
    const request = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith("/api/billing/subscription")) {
        return Response.json({ data: { window_subscription: { active: true, expires_at: expiresAt, models: [{ id: "chat-model", multiplier: "2" }] } } });
      }
      if (String(url).endsWith("/api/credential")) {
        expect(init?.method).toBe("POST");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer account-token-1");
        return Response.json({ data: { base_url: "https://relay.example/v1", api_key: "managed-relay-credential" } });
      }
      return base(url, init);
    });
    const client = new CloudModelsClient("https://cloud.example", request);
    await client.setSession({ accessToken: "account-token-1", userId: "user-1" });
    await expect(client.chatRelay("other-model")).rejects.toThrow("not available");
    expect(request.mock.calls.filter(([url]) => String(url).endsWith("/api/credential"))).toHaveLength(0);
    const [relay, sameAccount] = await Promise.all([client.chatRelay("chat-model"), client.chatRelay("chat-model")]);
    expect(relay).toMatchObject({ baseUrl: "https://relay.example/v1", apiKey: "managed-relay-credential" });
    expect(sameAccount.apiKey).toBe(relay.apiKey);
    expect(request.mock.calls.filter(([url]) => String(url).endsWith("/api/credential"))).toHaveLength(1);
    expiresAt = 1;
    await client.subscription(true);
    await expect(client.chatRelay("chat-model")).rejects.toThrow("not available");
    await client.setSession(null);
    expect(relay.signal.aborted).toBe(true);
    await expect(client.chatRelay("chat-model")).rejects.toThrow("Sign in");
  });
  it("dispatches with the subscription key, refreshes a revoked key and reports exhausted quota", async () => {
    const base = remote();
    let credentialReads = 0;
    const cloud = new CloudModelsClient("https://cloud.example", async (url, init) => {
      if (String(url).endsWith("/api/billing/subscription")) {
        return Response.json({ data: { window_subscription: { active: true, models: [
          { id: "chat-model", multiplier: "2", context_window: 32_768, max_output_tokens: 4_096 },
        ] } } });
      }
      if (String(url).endsWith("/api/credential")) {
        return Response.json({ data: { base_url: "https://relay.example/v1", api_key: "legacy-key", wallet_key: "wallet-key", subscription_key: `subscription-key-${++credentialReads}` } });
      }
      return base(url, init);
    });
    const directory = await mkdtemp(path.join(tmpdir(), "ohmygame-subscription-chat-"));
    directories.push(directory);
    const runtime = await ModelRuntime.create({ authPath: path.join(directory, "auth.json"), modelsPath: null, refreshOnCreate: false });
    await cloud.setSession({ accessToken: "account-token-1", userId: "user-1" });
    await syncCloudChatProvider(runtime, cloud);
    const model = runtime.getModel(CLOUD_CHAT_PROVIDER, "chat-model")!;
    expect(model).toMatchObject({ name: "chat-model · ×2", contextWindow: 32_768, maxTokens: 4_096 });
    const context = { messages: [{ role: "user" as const, content: "Hello", timestamp: 1 }] };
    const fetchRelay = vi.fn<typeof fetch>(async (url, init) => {
      const outgoing = new Request(url, init);
      expect(outgoing.url).toBe("https://relay.example/v1/chat/completions");
      expect(outgoing.redirect).toBe("error");
      if (fetchRelay.mock.calls.length === 1) {
        expect(outgoing.headers.get("authorization")).toBe("Bearer subscription-key-1");
        return Response.json({ error: { message: "invalid key" } }, { status: 401 });
      }
      expect(outgoing.headers.get("authorization")).toBe("Bearer subscription-key-2");
      return Response.json({ error: { message: "limit reached" } }, {
        status: 429, headers: { "x-subscription-limit": "weekly", "retry-after": "120" },
      });
    });
    const rejected = await runtime.streamSimple(model, context, { fetch: fetchRelay }).result();
    expect(rejected).toMatchObject({ stopReason: "error", errorMessage: expect.stringContaining("Try again") });
    expect(fetchRelay).toHaveBeenCalledTimes(1);

    const result = await runtime.streamSimple(model, context, { fetch: fetchRelay }).result();
    expect(result).toMatchObject({ stopReason: "error", errorMessage: "Subscription weekly limit reached. Resets in 2 min." });
    expect(fetchRelay).toHaveBeenCalledTimes(2);
    expect(credentialReads).toBe(2);
    await cloud.setSession(null);
    await syncCloudChatProvider(runtime, cloud);
    expect(runtime.getModel(CLOUD_CHAT_PROVIDER, "chat-model")).toBeUndefined();
  });
  it("switches existing Cloud conversations to the wallet key and scopes the choice to the signed-in account", async () => {
    const base = remote();
    const cloudFetch = vi.fn<typeof fetch>(async (url, init) => {
      const request = new Request(url, init);
      const route = new URL(request.url).pathname;
      if (route === "/api/billing/subscription") {
        return Response.json({ data: { window_subscription: { active: true, models: [{ id: "chat-model", multiplier: "2" }] } } });
      }
      if (route === "/api/credential") {
        return Response.json({ data: { base_url: "https://relay.example/v1", subscription_key: "subscription-key", wallet_key: "wallet-key" } });
      }
      if (request.url === "https://relay.example/v1/models") {
        expect(request.headers.get("authorization")).toBe("Bearer wallet-key");
        expect(request.redirect).toBe("error");
        return Response.json({ data: [
          { id: "chat-model", supported_endpoint_types: ["openai"] },
          { id: "video-model", supported_endpoint_types: ["openai-video"] },
        ] });
      }
      if (request.url === "https://cloud.example/api/usage?page=1") {
        expect(request.headers.get("authorization")).toBe("Bearer account-token-1");
        return Response.json({ data: { summary: { available_balance: 12.5, total_spend: 3, currency: "USD", range_days: 30 } } });
      }
      return base(url, init);
    });
    const { request, directory, runtime } = await fixture(cloudFetch);
    await request("/cloud/session", "PUT", { accessToken: "account-token-1", userId: "user-1" });
    expect((await request("/cloud/chat-funding?userId=user-1")).json()).toEqual({ funding: "subscription" });
    await vi.waitFor(async () => {
      expect((await request("/models?runtimes=1")).json().models).toContainEqual(expect.objectContaining({ provider: CLOUD_CHAT_PROVIDER, id: "chat-model" }));
    });
    const savedModel = runtime.getModel(CLOUD_CHAT_PROVIDER, "chat-model")!;
    const receivedKeys: Array<string | null> = [];
    const chat = () => runtime.streamSimple(savedModel, { messages: [{ role: "user", content: "Hello", timestamp: 1 }] }, {
      fetch: async (url, init) => {
        const outgoing = new Request(url, init);
        expect(outgoing.url).toBe("https://relay.example/v1/chat/completions");
        receivedKeys.push(outgoing.headers.get("authorization"));
        return Response.json({ error: { message: "Test response" } }, { status: 400 });
      },
    }).result();
    await chat();

    const mismatch = await request("/cloud/chat-funding", "PUT", { userId: "user-2", funding: "wallet" });
    expect(mismatch.statusCode).toBe(409);
    expect((await request("/cloud/chat-funding", "PUT", { userId: "user-1", funding: "wallet" })).statusCode).toBe(204);
    await chat();
    expect(receivedKeys).toEqual(["Bearer subscription-key", "Bearer wallet-key"]);
    const walletModels = (await request("/models?runtimes=1")).json().models;
    expect(walletModels.filter((model: { provider: string }) => model.provider === CLOUD_CHAT_PROVIDER)).toEqual([
      expect.objectContaining({ id: "chat-model", name: "chat-model" }),
    ]);
    expect((await request("/cloud/wallet?userId=user-1")).json()).toEqual({ balance: 12.5, spend: 3, currency: "USD", rangeDays: 30 });
    expect((await request("/cloud/wallet?userId=user-2")).json()).toBeNull();

    const settings = new CloudFundingSettings(directory);
    expect(await settings.get("user-1")).toBe("wallet");
    expect(await settings.get("user-2")).toBe("subscription");
    expect(await readFile(path.join(directory, "cloud-funding.json"), "utf8")).not.toContain("wallet-key");
  });

  it("uses only the account token and retries a lost create response with the same idempotency key", async () => {
    let first = true;
    const base = remote();
    const request = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith("/3d/jobs") && first) { first = false; throw new TypeError("Network failed"); }
      return base(url, init);
    });
    const wait = vi.fn(async (_ms: number, _signal: AbortSignal) => {});
    const client = new CloudModelsClient("https://cloud.example", request, wait);
    await client.setSession({ accessToken: "account-token-1", userId: "user-1" });
    expect(await client.generate(generation)).toMatchObject({ requestId: "job-1", bytes: TEST_GLB });
    const creates = request.mock.calls.filter(([url]) => String(url).endsWith("/3d/jobs"));
    expect(creates).toHaveLength(2);
    expect(creates[0]![1]?.headers).toEqual(creates[1]![1]?.headers);
    expect(JSON.parse(creates[0]![1]!.body as string)).toMatchObject({ provider: MODEL.provider, modelId: MODEL.id });
    expect(creates[0]![1]!.body).not.toContain("account-token");
    expect(wait.mock.calls[0]?.[0]).toBe(5000);
  });
  it("cancels only desktop waiting; it never calls upstream cancellation or refunds", async () => {
    const request = remote();
    const wait = vi.fn(async (_ms: number, signal: AbortSignal) => { signal.throwIfAborted(); });
    const client = new CloudModelsClient("https://cloud.example", request, wait);
    await client.setSession({ accessToken: "account-token-1", userId: "user-1" });
    const controller = new AbortController();
    const original = wait.getMockImplementation()!;
    wait.mockImplementation(async (ms, signal) => { controller.abort(); await original(ms, signal); });
    await expect(client.generate(generation, controller.signal)).rejects.toThrow();
    expect(request.mock.calls.some(([url]) => /cancel|refund/.test(String(url)))).toBe(false);
    expect(await client.jobs()).toEqual([]);
  });
  it("discards quota responses started before a generation changed the allowance", async () => {
    const base = remote();
    let quotaRequests = 0;
    let finishRefresh!: (response: Response) => void;
    const client = new CloudModelsClient("https://cloud.example", async (url, init) => {
      if (String(url).endsWith("/quotas")) {
        if (++quotaRequests === 2) return new Promise<Response>((resolve) => { finishRefresh = resolve; });
        return Response.json(quotas("user-1", quotaRequests > 2 ? 4 : 5));
      }
      return base(url, init);
    }, async () => {});
    await client.setSession({ accessToken: "account-token-1", userId: "user-1" });
    const refresh = client.quotas();
    await client.generate(generation);
    finishRefresh(Response.json(quotas("user-1", 5)));
    await refresh;
    expect(client.connection(MODEL.provider).quota).toBeUndefined();
    expect((await client.quotas())?.quotas[0]?.personal.remaining).toBe(4);
  });
  it("refreshes quota even when both submission responses are lost", async () => {
    const base = remote();
    let submissions = 0;
    const client = new CloudModelsClient("https://cloud.example", async (url, init) => {
      if (String(url).endsWith("/3d/jobs")) { submissions++; throw new TypeError("Network failed"); }
      if (String(url).endsWith("/quotas")) return Response.json(quotas("user-1", submissions ? 4 : 5));
      return base(url, init);
    });
    await client.setSession({ accessToken: "account-token-1", userId: "user-1" });
    await expect(client.generate(generation)).rejects.toThrow("Network failed");
    expect(submissions).toBe(2);
    expect(client.connection(MODEL.provider).quota).toBeUndefined();
    expect((await client.quotas())?.quotas[0]?.personal.remaining).toBe(4);
  });
  it("keeps a new account's quota when the old account's generation stops", async () => {
    let finishWait!: () => void;
    const client = new CloudModelsClient("https://cloud.example", remote(), async (_ms, signal) => {
      await new Promise<void>((resolve) => { finishWait = resolve; });
      signal.throwIfAborted();
    });
    await client.setSession({ accessToken: "account-token-1", userId: "user-1" });
    const generating = expect(client.generate(generation)).rejects.toThrow();
    await vi.waitFor(() => expect(finishWait).toBeTypeOf("function"));
    await client.setSession({ accessToken: "account-token-2", userId: "user-2" });
    finishWait();
    await generating;
    expect(client.connection(MODEL.provider)).toMatchObject({ userId: "user-2", availability: "ready", quota: { personal: { remaining: 5 } } });
  });
  it("keeps account-token refresh from cancelling generation and rejects unsafe cloud endpoints", async () => {
    const client = new CloudModelsClient("https://cloud.example", remote());
    await client.setSession({ accessToken: "account-token-1", userId: "user-1" });
    const request = remote(); const signals: AbortSignal[] = [];
    const observed = new CloudModelsClient("https://cloud.example", async (url, init) => { signals.push(init!.signal as AbortSignal); return request(url, init); }, async () => {});
    await observed.setSession({ accessToken: "account-token-1", userId: "user-1" });
    await observed.setSession({ accessToken: "renewed-token-1", userId: "user-1" });
    expect(signals[0]!.aborted).toBe(false);
    expect(() => new CloudModelsClient("http://remote.example")).toThrow(/HTTPS/);
    expect(() => new CloudModelsClient("https://username:password@cloud.example")).toThrow();
  });
  it("formats configurable quota units and never invents an unknown balance", () => {
    expect(cloudQuotaSummary({ availability: "sign_in_required" })).toMatch(/Sign in/);
    expect(cloudQuotaSummary({ availability: "unavailable" })).toMatch(/unavailable/);
    const quota = quotas().quotas[0]!;
    expect(cloudQuotaSummary({ availability: "ready", quota: { ...quota, unit: "tokens" } })).toBe("5 / 5 tokens left today");
    expect(cloudQuotaSummary({ availability: "ready", quota: { ...quota, personal: { ...quota.personal, remaining: null } } })).toBe("Quota unavailable");
    expect(cloudQuotaSummary({ availability: "ready", quota: { ...quota, personal: { ...quota.personal, limit: null } } })).toBe("5 models left today");
    expect(quotaResetTime({ ...quota, personal: { ...quota.personal, resetsAt: "2026-10-12T16:00:00.000Z" } }))
      .not.toBe(quotaResetTime(quota));
  });
  it("renders personal-only quota responses in settings and generation with one meter and held credits", () => {
    const quota = { ...quotas().quotas[0]!, unit: "credits" as const,
      personal: { limit: 20, used: 2, reserved: 1, remaining: 17, resetsAt: "2026-10-11T16:00:00.000Z" } };
    const details = renderToStaticMarkup(createElement(CloudQuotaDetails, { quota }));
    expect(details).toContain("Your daily credits");
    expect(details).toContain("17 / 20");
    const status = renderToStaticMarkup(createElement(CloudQuotaStatus, { cloud: { availability: "ready", quota }, estimatedCredits: 0.5, onSignIn: () => {} }));
    expect(status).toContain("17 / 20 credits left today");
    expect(status).toContain("0.5");
    expect(status).toContain("credits / generation");
    for (const html of [details, status]) {
      expect(html.match(/role="meter"/g)).toHaveLength(1);
      expect(html).toContain('aria-valuemax="20"');
      expect(html).toContain('aria-valuenow="17"');
      expect(html).toContain("85%");
      expect(html).toContain(quotaResetTime(quota));
      expect(html).toContain("1 credits held");
      expect(html).not.toContain("Shared");
    }
  });
  it("allows a cheaper tier at 0.5 credits remaining and disables an expensive tier", () => {
    const quota = { ...quotas().quotas[0]!, unit: "credits" as const,
      personal: { limit: 20, used: 19.5, reserved: 0, remaining: 0.5, resetsAt: "2026-10-11T16:00:00.000Z" } };
    const cloud = { availability: "ready" as const, quota };
    expect(canAffordCloudModel(cloud, 0.5)).toBe(true);
    expect(canAffordCloudModel(cloud, 1)).toBe(false);
    expect(canAffordCloudModel({ ...cloud, quota: { ...quota, personal: { ...quota.personal, remaining: 0.5 - Number.EPSILON } } }, 0.5)).toBe(true);
    expect(canAffordCloudModel({ ...cloud, availability: "personal_exhausted" }, 0.5)).toBe(false);
    expect(canAffordCloudModel({ ...cloud, availability: "sign_in_required" }, 0.5)).toBe(false);
    expect(canAffordCloudModel({ availability: "ready" }, 0.5)).toBe(false);
    expect(canAffordCloudModel({ ...cloud, quota: { ...quota, personal: { ...quota.personal, remaining: null } } }, 0.5)).toBe(false);
  });
  it("resolves a saved legacy rodin reference through the live free model catalog", async () => {
    const base = remote();
    const fast = vi.fn<typeof fetch>(async (url, init) => String(url).endsWith("/3d/jobs")
      ? Response.json({ id: "job-1", provider: MODEL.provider, modelId: MODEL.id, status: "succeeded", pollAfterMs: 5000 }) : base(url, init));
    const { app, request, cloudFetch } = await fixture(fast);
    await request("/cloud/session", "PUT", { accessToken: "account-token-1", userId: "user-1" });
    expect(await (await generate(app, { ...generation, model: { ...MODEL, id: "rodin" } })).finished()).toMatchObject({ status: "succeeded" });
    const submission = cloudFetch.mock.calls.find(([url]) => String(url).endsWith("/3d/jobs"));
    expect(JSON.parse(submission![1]!.body as string).modelId).toBe(HYPER3D_DEFAULT_TIER);
  });
  it("hides another account's cached quota immediately on logout or account switch", () => {
    const cloud = { availability: "ready" as const, userId: "user-1", quota: quotas().quotas[0] };
    expect(accountCloudState(cloud, undefined)).toEqual({ availability: "sign_in_required" });
    expect(accountCloudState(cloud, "user-2")).toEqual({ availability: "unavailable", message: "Checking account quota…" });
    expect(accountCloudState(cloud, "user-1")).toBe(cloud);
  });
});
async function allFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  // Background saves, such as the plugin grants written at startup, rename their
  // temporary file into place; one listed here may be gone by the time it is read.
  const read = (file: string) => readFile(file, "utf8").then((value) => [value], (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return (await Promise.all(entries.map((entry) => entry.isDirectory() ? allFiles(path.join(directory, entry.name)) : read(path.join(directory, entry.name))))).flat();
}
