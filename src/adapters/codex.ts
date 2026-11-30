import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getUnavailableModels } from "../core/agentstate.js";
import { runCaptured } from "../core/proc.js";
import { buildChildEnv } from "../core/secrets.js";
import type { NormalizedEvent } from "../core/types.js";
import { resolveAgentBin } from "./resolve.js";
import type {
  AdapterAuthStatus,
  AdapterFailure,
  AdapterFailureInput,
  AgentAdapter,
  LoginMethod,
  ModelOption,
} from "./types.js";
import {
  asRecord,
  cacheTtl,
  classifyStdFailure,
  classifyTextError,
  errorEvent,
  numberOf,
  parseJsonObject,
  standardPreamble,
  textOf,
  type CacheEntry,
} from "./util.js";

let detectCache: CacheEntry<Awaited<ReturnType<AgentAdapter["detect"]>>> | null = null;
let authCache: CacheEntry<AdapterAuthStatus> | null = null;
let modelCache: CacheEntry<ModelOption[]> | null = null;

function bin() {
  return resolveAgentBin("codex");
}

function codexHome(): string {
  return process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
}

async function codex(args: string[], timeoutMs = 20_000) {
  const { cmd, base } = bin();
  return runCaptured(cmd, [...base, ...args], { timeoutMs, env: buildChildEnv() });
}

function readDefaultModel(): string | undefined {
  try {
    const text = fs.readFileSync(path.join(codexHome(), "config.toml"), "utf8");
    const match = text.match(/^\s*model\s*=\s*"([^"]+)"/m);
    return match?.[1];
  } catch {
    return undefined;
  }
}

function readCachedModels(): ModelOption[] {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(codexHome(), "models_cache.json"), "utf8")) as unknown;
    const record = asRecord(raw);
    const models = record?.models;
    if (!Array.isArray(models)) return [];
    const defaultModel = readDefaultModel();
    const options: ModelOption[] = [];
    const ranked = models
      .map((item) => asRecord(item))
      .filter((item): item is Record<string, unknown> => Boolean(item))
      .filter((item) => textOf(item.visibility) === "list" || !item.visibility)
      .sort((a, b) => (numberOf(a.priority) ?? 999) - (numberOf(b.priority) ?? 999));
    for (const item of ranked) {
      const id = textOf(item.slug ?? item.id);
      if (!id) continue;
      options.push({
        id,
        label: textOf(item.display_name) || id,
        isDefault: id === defaultModel,
        source: "cache",
      });
    }
    return options;
  } catch {
    return [];
  }
}

function itemType(item: Record<string, unknown> | null): string {
  return textOf(item?.type ?? item?.item_type);
}

export function parseLine(line: string, stream?: "stdout" | "stderr"): NormalizedEvent[] {
  if (stream === "stderr") return [];
  const parsed = parseJsonObject(line);
  if (!parsed) return [];
  const events: NormalizedEvent[] = [];
  const type = textOf(parsed.type);
  if (type === "thread.started") {
    const sessionId = textOf(parsed.thread_id);
    if (sessionId) events.push({ t: "session", sessionId });
  }
  const item = asRecord(parsed.item);
  const kind = itemType(item);
  if (type === "item.completed" || type === "item.started") {
    if (kind === "agent_message" || kind === "assistant_message") {
      const text = textOf(item?.text ?? item?.content).slice(-20_000);
      if (text.trim()) events.push({ t: "text", text });
    }
    if (
      kind === "command_execution" ||
      kind === "file_change" ||
      kind === "mcp_tool_call" ||
      kind === "web_search"
    ) {
      const command = textOf(item?.command ?? item?.cmd);
      const file = textOf(item?.path ?? item?.file);
      events.push({
        t: "tool",
        name: kind,
        status: textOf(item?.status) === "failed" || type === "item.started" ? "completed" : "completed",
        summary: file || command,
        path: file || undefined,
      });
    }
    if (kind === "error") {
      const message = textOf(item?.message) || "Codex error";
      events.push(errorEvent(classifyTextError(message), message));
    }
  }
  if (type === "turn.completed") {
    const usage = asRecord(parsed.usage);
    const input = numberOf(usage?.input_tokens);
    const output = numberOf(usage?.output_tokens);
    events.push({
      t: "step",
      phase: "finish",
      tokens: input !== undefined || output !== undefined ? { input, output } : undefined,
    });
  }
  if (type === "turn.failed" || type === "error") {
    const message = textOf(parsed.message) || textOf(asRecord(parsed.error)?.message) || "Codex error";
    events.push(errorEvent(classifyTextError(message), message));
  }
  return events;
}

export function classifyFailure(input: AdapterFailureInput): AdapterFailure {
  return classifyStdFailure(input, "Codex");
}

export const codexAdapter: AgentAdapter = {
  id: "codex",
  displayName: "Codex",
  supportsFreeTier: false,

  async detect() {
    const ttl = cacheTtl();
    if (detectCache && Date.now() - detectCache.at < ttl) return detectCache.value;
    const result = await codex(["--version"], 15_000);
    const match = `${result.stdout}\n${result.stderr}`.match(/(\d+\.\d+\.\d+)/);
    const value =
      result.code === 0 || match
        ? { installed: true, version: match?.[1], path: bin().cmd }
        : { installed: false as const };
    detectCache = { at: Date.now(), value };
    return value;
  },

  async authStatus() {
    const ttl = cacheTtl();
    if (authCache && Date.now() - authCache.at < ttl) return authCache.value;
    const env = buildChildEnv();
    const hasKey = Boolean(env.OPENAI_API_KEY);
    const listed = await codex(["login", "status"], 20_000);
    const raw = `${listed.stdout}\n${listed.stderr}`;
    const loggedIn = listed.code === 0 && /logged in/i.test(raw);
    if (loggedIn) {
      const value: AdapterAuthStatus = {
        state: "ready",
        providers: hasKey ? ["openai", "OPENAI_API_KEY (env)"] : ["openai"],
        signedInProviders: ["openai"],
        envProviders: hasKey ? ["OPENAI_API_KEY"] : [],
        detail: raw.trim().split(/\r?\n/)[0]?.slice(0, 300),
      };
      authCache = { at: Date.now(), value };
      return value;
    }
    try {
      if (fs.existsSync(path.join(codexHome(), "auth.json"))) {
        const value: AdapterAuthStatus = {
          state: "ready",
          providers: ["openai"],
          signedInProviders: ["openai"],
          envProviders: hasKey ? ["OPENAI_API_KEY"] : [],
        };
        authCache = { at: Date.now(), value };
        return value;
      }
    } catch {
      /* ignore */
    }
    if (hasKey) {
      const value: AdapterAuthStatus = {
        state: "env_only",
        providers: ["OPENAI_API_KEY (env)"],
        signedInProviders: [],
        envProviders: ["OPENAI_API_KEY"],
        detail: "OPENAI_API_KEY is set. Codex is not signed in via ChatGPT.",
      };
      authCache = { at: Date.now(), value };
      return value;
    }
    const value: AdapterAuthStatus = {
      state: "unknown",
      providers: [],
      signedInProviders: [],
      envProviders: [],
      detail: raw.trim().slice(0, 300) || "Codex is not signed in.",
    };
    authCache = { at: Date.now(), value };
    return value;
  },

  async listModels(opts) {
    const ttl = cacheTtl();
    if (!opts?.refresh && modelCache && Date.now() - modelCache.at < ttl) {
      const unavailable = getUnavailableModels("codex");
      return modelCache.value.filter((model) => !(model.id in unavailable));
    }
    const models = readCachedModels();
    modelCache = { at: Date.now(), value: models };
    const unavailable = getUnavailableModels("codex");
    return models.filter((model) => !(model.id in unavailable));
  },

  defaultModel() {
    return readDefaultModel();
  },

  loginMethods() {
    return [
      { id: "codex_device", label: "ChatGPT device login", kind: "browser" },
      { id: "api_key_env", label: "OPENAI_API_KEY", kind: "api_key", envName: "OPENAI_API_KEY" },
    ];
  },

  installHint() {
    return "Install Codex with npm i -g @openai/codex";
  },

  installCommand() {
    return { cmd: "npm", args: ["i", "-g", "@openai/codex"] };
  },

  loginCommand(method: LoginMethod) {
    const { cmd, base } = bin();
    if (method === "codex_device" || method === "chatgpt_device") {
      return { cmd, args: [...base, "login"] };
    }
    return null;
  },

  preamble: standardPreamble,

  buildRun(opts) {
    const { cmd, base } = bin();
    const sandbox = opts.mode === "plan" ? "read-only" : "workspace-write";
    const args = [...base, "exec"];
    if (opts.sessionId) args.push("resume");
    args.push("--json", "-C", opts.cwd, "-c", `sandbox_mode="${sandbox}"`, "-c", 'approval_policy="never"');
    if (opts.model) args.push("--model", opts.model);
    if (opts.sessionId) args.push(opts.sessionId);
    args.push("-");
    return { cmd, args, env: {}, stdin: opts.message };
  },

  parseLine,
  classifyFailure,
  clearCache() {
    detectCache = null;
    authCache = null;
    modelCache = null;
  },
};
