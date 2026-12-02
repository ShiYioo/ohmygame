import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { CloudChatFunding } from "../shared/cloud-models.js";
import { writeAtomically } from "./checkpoint-objects.js";

/** The choice is local to this desktop profile and scoped to the Cloud account. */
export class CloudFundingSettings {
  private loaded?: Promise<Map<string, CloudChatFunding>>;
  private pending = Promise.resolve();

  constructor(private readonly directory: string) {}

  async get(userId: string): Promise<CloudChatFunding> {
    return (await this.load()).get(userId) ?? "subscription";
  }

  set(userId: string, funding: CloudChatFunding): Promise<void> {
    const write = this.pending.then(async () => {
      const accounts = new Map(await this.load());
      accounts.set(userId, funding);
      await mkdir(this.directory, { recursive: true });
      await writeAtomically(this.directory, path.join(this.directory, "cloud-funding.json"),
        JSON.stringify({ version: 1, accounts: Object.fromEntries(accounts) }) + "\n");
      this.loaded = Promise.resolve(accounts);
    });
    this.pending = write.catch(() => {});
    return write;
  }

  private load(): Promise<Map<string, CloudChatFunding>> {
    return this.loaded ??= (async () => {
      const text = await readFile(path.join(this.directory, "cloud-funding.json"), "utf8").catch((cause: NodeJS.ErrnoException) => {
        if (cause.code !== "ENOENT") throw cause;
        return undefined;
      });
      if (text === undefined) return new Map();
      const data = JSON.parse(text);
      if (data?.version !== 1 || !data.accounts || typeof data.accounts !== "object" || Array.isArray(data.accounts)) {
        throw new Error("Unsupported Cloud funding settings");
      }
      const accounts = new Map<string, CloudChatFunding>();
      for (const [id, funding] of Object.entries(data.accounts)) {
        if (funding !== "wallet" && funding !== "subscription") throw new Error("Invalid Cloud funding settings");
        accounts.set(id, funding);
      }
      return accounts;
    })();
  }
}
