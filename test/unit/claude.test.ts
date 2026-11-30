import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classifyFailure, claudeAdapter, parseLine } from "../../src/adapters/claude.js";
import type { NormalizedEvent } from "../../src/core/types.js";

type ErrorEvent = Extract<NormalizedEvent, { t: "error" }>;

function errorEvents(events: NormalizedEvent[]): ErrorEvent[] {
  return events.filter((event): event is ErrorEvent => event.t === "error");
}

function streamLines(): string[] {
  return fs
    .readFileSync(path.resolve("test/fixtures/claude/stream.jsonl"), "utf8")
    .split(/\r?\n/)
    .filter(Boolean);
}

// Pin the resolved binary so buildRun assertions do not depend on the host machine.
const BIN_ENV = "CODEHAND_CLAUDE_BIN";
const PRE_ENV = "CODEHAND_CLAUDE_PRE_ARGS";
const originalBin = process.env[BIN_ENV];
const originalPre = process.env[PRE_ENV];

beforeEach(() => {
  process.env[BIN_ENV] = "claude-test-bin";
  process.env[PRE_ENV] = "";
});

afterEach(() => {
  if (originalBin === undefined) delete process.env[BIN_ENV];
  else process.env[BIN_ENV] = originalBin;
  if (originalPre === undefined) delete process.env[PRE_ENV];
  else process.env[PRE_ENV] = originalPre;
});

describe("Claude Code output parser", () => {
  it("normalizes a recorded stream-json turn on default and stdout streams", () => {
    const lines = streamLines();
    const events = lines.flatMap((line) => parseLine(line));
    expect(lines.flatMap((line) => parseLine(line, "stdout"))).toEqual(events);

    expect(events).toContainEqual({ t: "session", sessionId: "sess-claude-1" });
    expect(events.some((event) => event.t === "text" && event.text.includes("SUMMARY:"))).toBe(true);
    expect(
      events.some(
        (event) =>
          event.t === "tool" &&
          event.name === "Edit" &&
          event.status === "completed" &&
          event.path === "src/a.ts",
      ),
    ).toBe(true);
    expect(
      events.some(
        (event) =>
          event.t === "permission_rejected" && event.permission === "Bash" && event.detail === "git push",
      ),
    ).toBe(true);

    const finish = events.find((event) => event.t === "step" && event.phase === "finish");
    expect(finish && finish.t === "step" ? finish.tokens : undefined).toEqual({ input: 20, output: 8 });
    expect(finish && finish.t === "step" ? finish.costUsd : undefined).toBe(0.02);
  });

  it("returns no events for stderr lines", () => {
    expect(parseLine("anything on stderr", "stderr")).toEqual([]);
    expect(parseLine(streamLines()[2] ?? "", "stderr")).toEqual([]);
  });

  it("classifies an is_error result as model_unavailable", () => {
    const line = '{"type":"result","is_error":true,"result":"Model unavailable"}';
    const events = parseLine(line);
    expect(parseLine(line, "stdout")).toEqual(events);
    const [error] = errorEvents(events);
    expect(error?.kind).toBe("model_unavailable");
    expect(error?.message).toBe("Model unavailable");

    const failure = classifyFailure({ exitCode: 1, stderrTail: "", errorEvents: errorEvents(events) });
    expect(failure.kind).toBe("model_unavailable");
    expect(failure.message).toContain("Model unavailable");
  });

  it("classifies stderr text when there are no error events", () => {
    const failure = classifyFailure({
      exitCode: 1,
      stderrTail: "authentication required",
      errorEvents: [],
    });
    expect(failure.kind).toBe("auth");
  });
});

describe("Claude Code buildRun", () => {
  const baseOpts = { message: "please edit", cwd: "/tmp/work", promptPath: "p", mode: "edit" as const };

  it("builds an edit-mode run with stream-json, acceptEdits and no permission prompts", () => {
    const run = claudeAdapter.buildRun(baseOpts);
    expect(run.cmd).toBe("claude-test-bin");
    expect(run.args).toEqual([
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      "acceptEdits",
      "--permission-prompts",
      "none",
      "-p",
    ]);
    expect(run.stdin).toBe("please edit");
  });

  it("uses plan permission mode without disabling permission prompts", () => {
    const run = claudeAdapter.buildRun({ ...baseOpts, mode: "plan" });
    expect(run.args).toEqual(expect.arrayContaining(["--permission-mode", "plan"]));
    expect(run.args).not.toContain("--permission-prompts");
    expect(run.args.at(-1)).toBe("-p");
  });

  it("adds --resume for an existing session", () => {
    const run = claudeAdapter.buildRun({ ...baseOpts, sessionId: "sess-claude-1" });
    expect(run.args).toEqual(expect.arrayContaining(["--resume", "sess-claude-1"]));
  });

  it("passes an explicit model", () => {
    const run = claudeAdapter.buildRun({ ...baseOpts, model: "opus" });
    expect(run.args).toEqual(expect.arrayContaining(["--model", "opus"]));
  });
});
