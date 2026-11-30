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

const CURATED: ModelOption[] = [
  { id: "default", label: "Default", isDefault: true, source: "curated" },
  { id: "sonnet", label: "Sonnet", source: "curated" },
  { id: "opus", label: "Opus", source: "curated" },
  { id: "haiku", label: "Haiku", source: "curated" },
  { id: "fable", label: "Fable", source: "curated" },
];

let detectCache: CacheEntry<Awaited<ReturnType<AgentAdapter["detect"]>>> | null = null;
let authCache: CacheEntry<AdapterAuthStatus> | null = null;
let modelCache: CacheEntry<ModelOption[]> | null = null;

function bin() {
  return resolveAgentBin("claude");
}

async function claude(args: string[], timeoutMs = 20_000) {
  const { cmd, base } = bin();
  return runCaptured(cmd, [...base, ...args], { timeoutMs, env: buildChildEnv() });
}

function settingsFiles(): string[] {
  const home = path.join(os.homedir(), ".claude", "settings.json");
  return [home];
}

function readSettingsModels(): { selected?: string; available: string[]; denied: Set<string> } {
  const available: string[] = [];
  const denied = new Set<string>();
  let selected: string | undefined;
  for (const file of settingsFiles()) {
    try {
      if (!fs.existsSync(file)) continue;
      const parsed = asRecord(JSON.parse(fs.readFileSync(file, "utf8")) as unknown);
      if (!parsed) continue;
      const model = textOf(parsed.model);
      if (model) selected = model;
      const listed = parsed.availableModels;
      if (Array.isArray(listed)) {
        for (const item of listed) {
          if (typeof item === "string" && item.trim()) available.push(item.trim());
        }
      }
      const blocked = parsed.deniedModels;
      if (Array.isArray(blocked)) {
        for (const item of blocked) {
          if (typeof item === "string" && item.trim()) denied.add(item.trim());
        }
      }
    } catch {
      /* ignore unreadable settings */
    }
  }
  return { selected, available, denied };
}

function toolPath(input: Record<string, unknown> | null): string | undefined {
  if (!input) return undefined;
  const file = textOf(input.file_path ?? input.filePath ?? input.path ?? input.file);
  return file || undefined;
}

export function parseLine(line: string, stream?: "stdout" | "stderr"): NormalizedEvent[] {
  if (stream === "stderr") return [];
  const parsed = parseJsonObject(line);
  if (!parsed) return [];
  const events: NormalizedEvent[] = [];
  const sessionId = textOf(parsed.session_id);
  if (sessionId) events.push({ t: "session", sessionId });
  const type = textOf(parsed.type);
  if (type === "assistant") {
    const message = asRecord(parsed.message);
    const content = message?.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        const rec = asRecord(block);
        if (!rec) continue;
        const blockType = textOf(rec.type);
        if (blockType === "text") {
          const text = textOf(rec.text).slice(-20_000);
          if (text.trim()) events.push({ t: "text", text });
        }
        if (blockType === "tool_use") {
          const input = asRecord(rec.input);
          events.push({
            t: "tool",
            name: textOf(rec.name) || "tool",
            status: "completed",
            summary: toolPath(input) ?? "",
            path: toolPath(input),
          });
        }
      }
    }
  }
  if (type === "result") {
    const usage = asRecord(parsed.usage);
    const input = numberOf(usage?.input_tokens ?? parsed.input_tokens);
    const output = numberOf(usage?.output_tokens ?? parsed.output_tokens);
    const cost = numberOf(parsed.total_cost_usd);
    events.push({
      t: "step",
      phase: "finish",
      tokens: input !== undefined || output !== undefined ? { input, output } : undefined,
      costUsd: cost,
    });
    const denials = parsed.permission_denials;
    if (Array.isArray(denials)) {
      for (const denial of denials) {
        const rec = asRecord(denial);
        const name = textOf(rec?.tool_name ?? rec?.name) || "tool";
        events.push({
          t: "permission_rejected",
          permission: name,
          detail: textOf(rec?.command ?? rec?.message ?? rec?.tool_use_id),
        });
      }
    }
    if (parsed.is_error === true) {
      const message =
        textOf(parsed.result) || textOf(parsed.error) || textOf(parsed.subtype) || "Claude Code error";
      events.push(errorEvent(classifyTextError(message), message));
    }
  }
  return events;
}

export function classifyFailure(input: AdapterFailureInput): AdapterFailure {
  return classifyStdFailure(input, "Claude Code");
}

export const claudeAdapter: AgentAdapter = {
  id: "claude",
  displayName: "Claude Code",
  supportsFreeTier: false,

  async detect() {
    const ttl = cacheTtl();
    if (detectCache && Date.now() - detectCache.at < ttl) return detectCache.value;
    const result = await claude(["--version"], 15_000);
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
    const hasKey = Boolean(env.ANTHROPIC_API_KEY);
    const listed = await claude(["auth", "status"], 20_000);
    const raw = `${listed.stdout}\n${listed.stderr}`;
    let loggedIn = false;
    try {
      const parsed = parseJsonObject(listed.stdout.trim()) ?? asRecord(JSON.parse(listed.stdout) as unknown);
      if (parsed && parsed.loggedIn === true) loggedIn = true;
    } catch {
      loggedIn = /loggedIn["']?\s*:\s*true/i.test(raw) || /logged in/i.test(raw);
    }
    if (listed.code === 0 && /loggedIn["']?\s*:\s*true/i.test(raw)) loggedIn = true;
    if (loggedIn) {
      const value: AdapterAuthStatus = {
        state: "ready",
        providers: hasKey ? ["anthropic", "ANTHROPIC_API_KEY (env)"] : ["anthropic"],
        signedInProviders: ["anthropic"],
        envProviders: hasKey ? ["ANTHROPIC_API_KEY"] : [],
      };
      authCache = { at: Date.now(), value };
      return value;
    }
    if (hasKey) {
      const value: AdapterAuthStatus = {
        state: "env_only",
        providers: ["ANTHROPIC_API_KEY (env)"],
        signedInProviders: [],
        envProviders: ["ANTHROPIC_API_KEY"],
        detail: "ANTHROPIC_API_KEY is set. Claude Code is not signed in via OAuth.",
      };
      authCache = { at: Date.now(), value };
      return value;
    }
    const value: AdapterAuthStatus = {
      state: listed.code === 0 ? "anonymous" : "unknown",
      providers: [],
      signedInProviders: [],
      envProviders: [],
      detail: listed.code === 0 ? "Claude Code is not signed in." : listed.stderr.trim().slice(0, 300),
    };
    authCache = { at: Date.now(), value };
    return value;
  },

  async listModels(opts) {
    const ttl = cacheTtl();
    if (!opts?.refresh && modelCache && Date.now() - modelCache.at < ttl) {
      const unavailable = getUnavailableModels("claude");
      return modelCache.value.filter((model) => !(model.id in unavailable));
    }
    const settings = readSettingsModels();
    const seen = new Set<string>();
    const models: ModelOption[] = [];
    const add = (option: ModelOption) => {
      if (!option.id || settings.denied.has(option.id) || seen.has(option.id)) return;
      seen.add(option.id);
      models.push({
        ...option,
        isDefault: option.id === settings.selected || option.isDefault,
      });
    };
    if (settings.selected) {
      add({
        id: settings.selected,
        label: settings.selected,
        isDefault: true,
        source: "config",
      });
    }
    for (const item of CURATED) add(item);
    for (const id of settings.available) add({ id, label: id, source: "config" });
    modelCache = { at: Date.now(), value: models };
    const unavailable = getUnavailableModels("claude");
    return models.filter((model) => !(model.id in unavailable));
  },

  defaultModel() {
    return readSettingsModels().selected || "default";
  },

  loginMethods() {
    return [
      { id: "claude_oauth", label: "Claude account (browser)", kind: "browser" },
      { id: "api_key_env", label: "ANTHROPIC_API_KEY", kind: "api_key", envName: "ANTHROPIC_API_KEY" },
    ];
  },

  installHint() {
    return "Install Claude Code with npm i -g @anthropic-ai/claude-code";
  },

  installCommand() {
    return { cmd: "npm", args: ["i", "-g", "@anthropic-ai/claude-code"] };
  },

  loginCommand(method: LoginMethod) {
    const { cmd, base } = bin();
    if (method === "claude_oauth") return { cmd, args: [...base, "auth", "login"] };
    return null;
  },

  preamble: standardPreamble,

  buildRun(opts) {
    const { cmd, base } = bin();
    const args = [
      ...base,
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      opts.mode === "plan" ? "plan" : "acceptEdits",
    ];
    if (opts.mode === "edit") args.push("--permission-prompts", "none");
    if (opts.model) args.push("--model", opts.model);
    if (opts.sessionId) args.push("--resume", opts.sessionId);
    args.push("-p");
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
