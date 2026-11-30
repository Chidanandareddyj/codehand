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
  return resolveAgentBin("antigravity");
}

function childEnv(): NodeJS.ProcessEnv {
  return { ...buildChildEnv(), AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
}

async function agy(args: string[], timeoutMs = 25_000) {
  const { cmd, base } = bin();
  return runCaptured(cmd, [...base, ...args], { timeoutMs, env: childEnv() });
}

function settingsPath(): string {
  return path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json");
}

function hasGeminiKey(): boolean {
  const env = buildChildEnv();
  if (env.GEMINI_API_KEY || env.AGY_ADC_AUTH === "true") return true;
  try {
    const parsed = asRecord(JSON.parse(fs.readFileSync(settingsPath(), "utf8")) as unknown);
    return textOf(parsed?.modelProvider) === "gemini" && Boolean(env.GEMINI_API_KEY);
  } catch {
    return Boolean(env.GEMINI_API_KEY);
  }
}

function parseModelLine(line: string): ModelOption | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const [id, ...rest] = trimmed.split("\t");
  if (!id) return null;
  const label = rest.join("\t").trim();
  return { id, label: label || id, source: "cli" };
}

export function parseLine(line: string, stream?: "stdout" | "stderr"): NormalizedEvent[] {
  if (stream === "stderr") {
    const trimmed = line.trim();
    if (/denied|permission|not allowed|blocked/i.test(trimmed)) {
      return [{ t: "permission_rejected", permission: "tool", detail: trimmed.slice(0, 300) }];
    }
    return [];
  }
  const parsed = parseJsonObject(line);
  if (!parsed) return [];
  const events: NormalizedEvent[] = [];
  const eventName = textOf(parsed.event);
  const conversationId = textOf(
    parsed.conversation_id ??
      asRecord(parsed.init)?.conversation_id ??
      asRecord(parsed.result)?.conversation_id,
  );
  if (eventName === "init") {
    const init = asRecord(parsed.init);
    const id = conversationId || textOf(init?.conversation_id);
    if (id) events.push({ t: "session", sessionId: id });
  } else if (conversationId && eventName === "result") {
    events.push({ t: "session", sessionId: conversationId });
  }
  if (eventName === "step_update") {
    const step = asRecord(parsed.step_update);
    const text = textOf(step?.text_delta ?? step?.text).slice(-20_000);
    const toolName = textOf(step?.tool_name ?? asRecord(step?.tool_info)?.name);
    const stepType = textOf(step?.step_type);
    if (toolName || stepType === "tool") {
      const info = asRecord(step?.tool_info);
      const file = textOf(info?.path ?? asRecord(info?.parameters)?.path);
      events.push({
        t: "tool",
        name: toolName || "tool",
        status: textOf(info?.error) ? "error" : "completed",
        summary: file || textOf(info?.output).slice(0, 120),
        path: file || undefined,
      });
    } else if (text.trim()) {
      events.push({ t: "text", text });
    }
    const usage = asRecord(step?.usage);
    if (usage && textOf(step?.state) === "DONE" && stepType === "agent_response") {
      const input = numberOf(usage.input_tokens ?? usage.prompt_tokens);
      const output = numberOf(usage.output_tokens);
      events.push({
        t: "step",
        phase: "finish",
        tokens: input !== undefined || output !== undefined ? { input, output } : undefined,
      });
    }
  }
  if (eventName === "result") {
    const result = asRecord(parsed.result);
    const usage = asRecord(result?.usage);
    const input = numberOf(usage?.input_tokens ?? usage?.prompt_tokens);
    const output = numberOf(usage?.output_tokens);
    events.push({
      t: "step",
      phase: "finish",
      tokens: input !== undefined || output !== undefined ? { input, output } : undefined,
    });
    const response = textOf(result?.response);
    if (response.trim()) events.push({ t: "text", text: response.slice(-20_000) });
    const status = textOf(result?.status);
    if (status && status !== "SUCCESS" && status !== "WAITING") {
      const message = textOf(result?.error) || status;
      events.push(errorEvent(classifyTextError(message), message || "Antigravity error"));
    }
  }
  return events;
}

export function classifyFailure(input: AdapterFailureInput): AdapterFailure {
  return classifyStdFailure(input, "Antigravity");
}

export const antigravityAdapter: AgentAdapter = {
  id: "antigravity",
  displayName: "Antigravity",
  supportsFreeTier: false,

  async detect() {
    const ttl = cacheTtl();
    if (detectCache && Date.now() - detectCache.at < ttl) return detectCache.value;
    const result = await agy(["--version"], 15_000);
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
    const listed = await agy(["models"], 25_000);
    const models = listed.stdout
      .split(/\r?\n/)
      .map(parseModelLine)
      .filter((item): item is ModelOption => Boolean(item));
    if (listed.code === 0 && models.length > 0) {
      const value: AdapterAuthStatus = {
        state: "ready",
        providers: ["antigravity"],
        signedInProviders: ["antigravity"],
        envProviders: hasGeminiKey() ? ["GEMINI_API_KEY"] : [],
      };
      authCache = { at: Date.now(), value };
      return value;
    }
    if (hasGeminiKey()) {
      const value: AdapterAuthStatus = {
        state: "env_only",
        providers: ["GEMINI_API_KEY (env)"],
        signedInProviders: [],
        envProviders: ["GEMINI_API_KEY"],
        detail: "GEMINI_API_KEY is set. agy models did not return a live catalog.",
      };
      authCache = { at: Date.now(), value };
      return value;
    }
    const errText = listed.stderr.trim();
    const value: AdapterAuthStatus = {
      state: /auth/i.test(errText) ? "anonymous" : "unknown",
      providers: [],
      signedInProviders: [],
      envProviders: [],
      detail: errText.slice(0, 300) || "Antigravity is not signed in.",
    };
    authCache = { at: Date.now(), value };
    return value;
  },

  async listModels(opts) {
    const ttl = cacheTtl();
    if (!opts?.refresh && modelCache && Date.now() - modelCache.at < ttl) {
      const unavailable = getUnavailableModels("antigravity");
      return modelCache.value.filter((model) => !(model.id in unavailable));
    }
    const listed = await agy(["models"], 25_000);
    const models = listed.stdout
      .split(/\r?\n/)
      .map(parseModelLine)
      .filter((item): item is ModelOption => Boolean(item));
    modelCache = { at: Date.now(), value: models };
    const unavailable = getUnavailableModels("antigravity");
    return models.filter((model) => !(model.id in unavailable));
  },

  defaultModel() {
    return undefined;
  },

  loginMethods() {
    return [
      { id: "antigravity_login", label: "Antigravity / Gemini sign-in", kind: "browser" },
      { id: "api_key_env", label: "GEMINI_API_KEY", kind: "api_key", envName: "GEMINI_API_KEY" },
    ];
  },

  installHint() {
    return "Install the Antigravity CLI (agy) from https://antigravity.google/docs/cli/ then sign in.";
  },

  installCommand() {
    return null;
  },

  loginCommand(method: LoginMethod) {
    const { cmd, base } = bin();
    if (method === "antigravity_login") return { cmd, args: [...base] };
    return null;
  },

  preamble: standardPreamble,

  buildRun(opts) {
    const { cmd, base } = bin();
    const args = [
      ...base,
      "-p",
      opts.message,
      "--output-format",
      "stream-json",
      "--mode",
      opts.mode === "plan" ? "plan" : "accept-edits",
    ];
    if (opts.model) args.push("--model", opts.model);
    if (opts.sessionId) args.push("--conversation", opts.sessionId);
    return { cmd, args, env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" } };
  },

  parseLine,
  classifyFailure,
  clearCache() {
    detectCache = null;
    authCache = null;
    modelCache = null;
  },
};
