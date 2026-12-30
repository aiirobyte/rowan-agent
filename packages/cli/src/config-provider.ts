import { readFile, writeFile } from "node:fs/promises";
import type { AgentId } from "@rowan-agent/agent";
import {
  assertConfigIdentity,
  brandConfigToken,
  type AgentConfiguration,
  type ConfigProvider,
  type ConfigPutResult,
  type ConfigResolution,
  type ConfigToken,
  type ConfigurationSnapshot,
} from "@rowan-agent/agent/runtime";

/*
 * The CLI owns the executable configuration adapter. The Durable Store keeps
 * only an opaque token; this adapter binds the current workspace configuration
 * to an Agent for the lifetime of the process.
 */
export class CliConfigProvider implements ConfigProvider {
  private readonly configs = new Map<string, AgentConfiguration | ConfigurationSnapshot>();
  private readonly manifests = new Map<string, { agentId: AgentId; identity: string }>();

  constructor(private readonly manifestPath: string) {}

  async load(): Promise<void> {
    try {
      const value = JSON.parse(await readFile(this.manifestPath, "utf8")) as Record<string, { agentId?: string; identity?: string }>;
      for (const [token, entry] of Object.entries(value)) {
        if (typeof entry.agentId === "string" && typeof entry.identity === "string") {
          this.manifests.set(token, { agentId: entry.agentId as AgentId, identity: entry.identity });
        }
      }
    } catch {
      // A missing manifest is normal on first use; malformed state is ignored and rebuilt.
    }
  }

  bind(agentId: AgentId, config: AgentConfiguration | ConfigurationSnapshot): ConfigToken {
    const identity = configIdentity(config);
    const token = tokenFor(agentId, identity);
    this.configs.set(token, config);
    this.remember(token, agentId, identity);
    return token;
  }

  async flush(): Promise<void> {
    await this.persist();
  }

  async put(input: { agentId: AgentId; config: AgentConfiguration | ConfigurationSnapshot; operationId: string; signal: AbortSignal }): Promise<ConfigPutResult> {
    if (input.signal.aborted) throw abortError();
    const token = this.bind(input.agentId, input.config);
    await this.persist();
    return { kind: "stored", token };
  }

  async delete(input: { agentId: AgentId; signal: AbortSignal }): Promise<void> {
    if (input.signal.aborted) throw abortError();
    for (const [token, entry] of this.manifests) {
      if (entry.agentId !== input.agentId) continue;
      this.manifests.delete(token);
      this.configs.delete(token);
    }
    await this.persist();
  }

  async resolve(input: { agentId: AgentId; token: ConfigToken; signal: AbortSignal }): Promise<ConfigResolution> {
    if (input.signal.aborted) throw abortError();
    const entry = this.manifests.get(String(input.token));
    const config = this.configs.get(String(input.token));
    if (!entry || entry.agentId !== input.agentId || !config || config.identity !== entry.identity) {
      return { kind: "unavailable", reason: "The requested immutable workspace configuration is not loaded." };
    }
    return { kind: "available", config };
  }

  private remember(token: string, agentId: AgentId, identity: string): void {
    this.manifests.set(token, { agentId, identity });
  }

  private async persist(): Promise<void> {
    await writeFile(this.manifestPath, `${JSON.stringify(Object.fromEntries(this.manifests), null, 2)}\n`, "utf8");
  }
}

function configIdentity(config: AgentConfiguration | ConfigurationSnapshot): string {
  assertConfigIdentity(config.identity);
  return config.identity;
}

function tokenFor(agentId: AgentId, identity: string): ConfigToken {
  return brandConfigToken(`cfg_${encodeURIComponent(agentId)}_${encodeURIComponent(identity)}`);
}

function abortError(): Error {
  const error = new Error("Operation aborted.");
  error.name = "AbortError";
  return error;
}
