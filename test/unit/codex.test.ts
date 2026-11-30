import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { classifyFailure, codexAdapter, parseLine } from "../../src/adapters/codex.js";
import type { NormalizedEvent } from "../../src/core/types.js";

const fake = fileURLToPath(new URL("../fake-codex.mjs", import.meta.url));
const sessionId = "11111111-2222-3333-4444-555555555555";

function errorEvents(events: NormalizedEvent[]): Extract<NormalizedEvent, { t: "error" }>[] {
  return events.filter((event): event is Extract<NormalizedEvent, { t: "error" }> => event.t === "error");
}

function fixtureLines(): string[] {
  return fs.readFileSync(path.resolve("test/fixtures/codex/stream.jsonl"), "utf8").split(/\r?\n/);
}

function runFake(
  scenario: string,
  opts: { message: string; mode: "edit" | "plan"; sessionId?: string },
): ReturnType<typeof spawnSync> {
  process.env.FAKE_CODEX_SCENARIO = scenario;
  const run = codexAdapter.buildRun({ ...opts, cwd: process.cwd(), promptPath: "" });
  return spawnSync(run.cmd, run.args, { input: run.stdin, encoding: "utf8" });
}

beforeEach(() => {
  process.env.CODEHAND_CODEX_BIN = process.execPath;
  process.env.CODEHAND_CODEX_PRE_ARGS = fake;
  delete process.env.FAKE_CODEX_SCENARIO;
  codexAdapter.clearCache();
});

describe("Codex output parser", () => {
  it("normalizes a recorded jsonl turn", () => {
    const events = fixtureLines().flatMap((line) => parseLine(line));
    expect(events.some((event) => event.t === "session" && event.sessionId === sessionId)).toBe(true);
    expect(events.some((event) => event.t === "text" && event.text.includes("SUMMARY:"))).toBe(true);
    expect(
      events.some(
        (event) => event.t === "tool" && event.name === "file_change" && event.path === "src/foo.ts",
      ),
    ).toBe(true);
    const finish = events.find((event) => event.t === "step" && event.phase === "finish");
    expect(finish && finish.t === "step" ? finish.tokens : undefined).toEqual({ input: 20, output: 8 });
  });

  it("ignores stderr lines", () => {
    const [line] = fixtureLines();
    expect(parseLine(line, "stderr")).toEqual([]);
  });

  it("classifies turn.failed and type error messages", () => {
    const failed = parseLine('{"type":"turn.failed","message":"Quota exceeded: usage limit reached"}');
    const [quota] = errorEvents(failed);
    expect(quota?.kind).toBe("quota");

    const failure = classifyFailure({ exitCode: 1, stderrTail: "", errorEvents: errorEvents(failed) });
    expect(failure.kind).toBe("quota");
    expect(failure.isProviderError).toBe(true);

    const typed = parseLine('{"type":"error","message":"Model unavailable"}');
    const [model] = errorEvents(typed);
    expect(model?.kind).toBe("model_unavailable");
  });
});

describe("Codex run arguments", () => {
  it("starts a new edit turn without --full-auto", () => {
    const message = "fix the parser";
    const run = codexAdapter.buildRun({ message, cwd: "/repo", mode: "edit", promptPath: "" });
    expect(run.args[1]).toBe("exec");
    expect(run.args).toContain("--json");
    expect(run.args[run.args.indexOf("-C") + 1]).toBe("/repo");
    expect(run.args).toContain('sandbox_mode="workspace-write"');
    expect(run.args).toContain('approval_policy="never"');
    expect(run.args.at(-1)).toBe("-");
    expect(run.stdin).toBe(message);
    expect(run.args).not.toContain("--full-auto");
  });

  it("uses the read-only sandbox for plan mode", () => {
    const run = codexAdapter.buildRun({ message: "plan it", cwd: "/repo", mode: "plan", promptPath: "" });
    expect(run.args).toContain('sandbox_mode="read-only"');
    expect(run.args).not.toContain('sandbox_mode="workspace-write"');
  });

  it("resumes a stored session", () => {
    const run = codexAdapter.buildRun({
      message: "continue",
      cwd: "/repo",
      mode: "edit",
      sessionId,
      promptPath: "",
    });
    expect(run.args[1]).toBe("exec");
    expect(run.args[2]).toBe("resume");
    expect(run.args).toContain(sessionId);
    expect(run.args.at(-1)).toBe("-");
    expect(run.stdin).toBe("continue");
    expect(run.args).not.toContain("--full-auto");
  });
});

describe("fake Codex CLI", () => {
  it("detects the fake version and ChatGPT login", async () => {
    const detected = await codexAdapter.detect();
    expect(detected).toMatchObject({ installed: true, version: "0.172.0" });
    const auth = await codexAdapter.authStatus();
    expect(auth.state).toBe("ready");
    expect(auth.signedInProviders).toContain("openai");
  });

  it("streams a completed turn", () => {
    const result = runFake("done", { message: "edit foo", mode: "edit" });
    expect(result.status).toBe(0);
    const events = String(result.stdout)
      .split(/\r?\n/)
      .flatMap((line) => parseLine(line));
    expect(events.some((event) => event.t === "session" && event.sessionId === sessionId)).toBe(true);
    expect(events.some((event) => event.t === "text" && event.text.includes("SUMMARY:"))).toBe(true);
    const finish = events.find((event) => event.t === "step" && event.phase === "finish");
    expect(finish && finish.t === "step" ? finish.tokens : undefined).toEqual({ input: 20, output: 8 });
  });

  it("streams a need-input turn", () => {
    const result = runFake("needs_input", { message: "edit foo", mode: "edit" });
    expect(result.status).toBe(0);
    const events = String(result.stdout)
      .split(/\r?\n/)
      .flatMap((line) => parseLine(line));
    expect(events.some((event) => event.t === "text" && event.text.includes("NEEDS_INPUT:"))).toBe(true);
  });

  it("reports quota and model failures", () => {
    const cases = [
      ["fail_quota", "quota"],
      ["fail_model", "model_unavailable"],
    ] as const;
    for (const [scenario, kind] of cases) {
      const result = runFake(scenario, { message: "edit foo", mode: "edit" });
      expect(result.status).toBe(1);
      const events = String(result.stdout)
        .split(/\r?\n/)
        .flatMap((line) => parseLine(line));
      const failure = classifyFailure({
        exitCode: result.status,
        stderrTail: String(result.stderr),
        errorEvents: errorEvents(events),
      });
      expect(failure.kind).toBe(kind);
    }
  });
});
