import { redact } from "../core/redact.js";
import type { ErrorKind, NormalizedEvent } from "../core/types.js";
import type { AdapterFailure, AdapterFailureInput } from "./types.js";

export interface CacheEntry<T> {
  at: number;
  value: T;
}

export function cacheTtl(): number {
  if (process.env.CODEHAND_CACHE_MS !== undefined) return Number(process.env.CODEHAND_CACHE_MS) || 0;
  return 60_000;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

export function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function numberOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function parseJsonObject(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    return asRecord(JSON.parse(trimmed) as unknown);
  } catch {
    return null;
  }
}

/** Classify raw error or stderr text into a normalized ErrorKind. */
export function classifyTextError(text: string): ErrorKind {
  const lower = text.toLowerCase();
  if (/provider\.free-limit|free[-_ ]limit|quota|insufficient|billing|usage limit/.test(lower)) {
    return "quota";
  }
  if (
    /model unavailable|model_unavailable|model not found|unknown model|invalid model|model is not available/.test(
      lower,
    )
  ) {
    return "model_unavailable";
  }
  if (/429|rate[-_ ]limit|too many requests/.test(lower)) {
    return "rate_limit";
  }
  if (
    /401|403|unauthorized|not authenticated|authentication required|no provider|missing api key|invalid api key/.test(
      lower,
    )
  ) {
    return "auth";
  }
  if (/enotfound|econnreset|etimedout|network|fetch failed|econnrefused/.test(lower)) {
    return "network";
  }
  if (/session not found|thread not found|conversation not found/.test(lower)) {
    return "bad_input";
  }
  return "unknown";
}

export function classifySpawnFailure(input: AdapterFailureInput, name: string): AdapterFailure | null {
  if (input.spawnErrorCode === "ENOENT") {
    return {
      kind: "not_installed",
      message: `${name} could not be started. Is it installed and on PATH?`,
    };
  }
  if (input.spawnErrorCode) {
    return {
      kind: "crashed",
      message: `Failed to start ${name} (${input.spawnErrorCode}).`,
    };
  }
  if (input.signal) {
    return {
      kind: "crashed",
      message: `${name} was terminated by signal ${input.signal}.`,
    };
  }
  return null;
}

export function classifyFromErrorEvents(input: AdapterFailureInput, name: string): AdapterFailure | null {
  const lastError = input.errorEvents.at(-1);
  if (!lastError) return null;
  return {
    kind: lastError.kind,
    message: redact(lastError.message).trim().slice(-500) || `${name} error.`,
    isProviderError: lastError.kind === "quota" || lastError.kind === "rate_limit",
  };
}

export function classifyStdFailure(input: AdapterFailureInput, name: string): AdapterFailure {
  const fromEvents = classifyFromErrorEvents(input, name);
  if (fromEvents) return fromEvents;
  const fromSpawn = classifySpawnFailure(input, name);
  if (fromSpawn) return fromSpawn;
  const text = `${input.stderrTail}\nexit:${input.exitCode ?? ""}`;
  const kind = classifyTextError(text);
  const message =
    redact(input.stderrTail).trim().slice(-500) || `${name} exited with code ${input.exitCode ?? "unknown"}.`;
  return {
    kind,
    message,
    isProviderError: kind === "quota" || kind === "rate_limit",
  };
}

export function standardPreamble(workdir: string, branch: string): string {
  return [
    `You are working in a git worktree at ${workdir} on branch ${branch}. Edit files only inside it.`,
    "Leave committing to the user. When you finish, end your reply with:",
    "SUMMARY:",
    "- 3 to 6 short lines on what you changed and why",
    "If you need a decision from the user before you can continue, stop and end your reply with one line:",
    "NEEDS_INPUT: <your question>",
    "Task:",
    "",
  ].join("\n");
}

export function errorEvent(kind: ErrorKind, message: string): NormalizedEvent {
  return { t: "error", kind, message: message.slice(0, 500) };
}
