import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { antigravityAdapter, classifyFailure, parseLine } from "../../src/adapters/antigravity.js";
import type { NormalizedEvent } from "../../src/core/types.js";

type ErrorEvent = Extract<NormalizedEvent, { t: "error" }>;

function errorEvents(events: NormalizedEvent[]): ErrorEvent[] {
  return events.filter((event): event is ErrorEvent => event.t === "error");
}

function streamLines(): string[] {
  return fs
    .readFileSync(path.resolve("test/fixtures/antigravity/stream.jsonl"), "utf8")
    .split(/\r?\n/)
    .filter(Boolean);
}

// Pin the resolved binary so buildRun assertions do not depend on the host machine.
const BIN_ENV = "CODEHAND_ANTIGRAVITY_BIN";
const PRE_ENV = "CODEHAND_ANTIGRAVITY_PRE_ARGS";
const originalBin = process.env[BIN_ENV];
const originalPre = process.env[PRE_ENV];

beforeEach(() => {
  process.env[BIN_ENV] = "agy-test-bin";
  process.env[PRE_ENV] = "";
});

afterEach(() => {
  if (originalBin === undefined) delete process.env[BIN_ENV];
  else process.env[BIN_ENV] = originalBin;
  if (originalPre === undefined) delete process.env[PRE_ENV];
  else process.env[PRE_ENV] = originalPre;
});

describe("Antigravity output parser", () => {
  it("normalizes a recorded event stream on default and stdout streams", () => {
    const lines = streamLines();
    const events = lines.flatMap((line) => parseLine(line));
    expect(lines.flatMap((line) => parseLine(line, "stdout"))).toEqual(events);

    expect(events).toContainEqual({ t: "session", sessionId: "agy-1" });
    expect(events.some((event) => event.t === "text" && event.text.includes("SUMMARY:"))).toBe(true);
    expect(
      events.some(
        (event) =>
          event.t === "tool" &&
          event.name === "write_file" &&
          event.status === "completed" &&
          event.path === "src/b.ts",
      ),
    ).toBe(true);

    const finish = events.find((event) => event.t === "step" && event.phase === "finish");
    expect(finish && finish.t === "step" ? finish.tokens : undefined).toEqual({ input: 11, output: 4 });
    expect(errorEvents(events)).toEqual([]);
  });

  it("maps permission-denied stderr text to a rejected permission", () => {
    const events = parseLine("permission denied for write_file", "stderr");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ t: "permission_rejected", permission: "tool" });
    const first = events[0];
    const detail = first && first.t === "permission_rejected" ? first.detail : "";
    expect(detail).toContain("permission denied");
    expect(parseLine("just a warning", "stderr")).toEqual([]);
  });

  it("classifies an ERROR result with authentication required as auth", () => {
    const line =
      '{"event":"result","result":{"conversation_id":"agy-1","status":"ERROR","error":"authentication required"}}';
    const events = parseLine(line);
    expect(parseLine(line, "stdout")).toEqual(events);
    const [error] = errorEvents(events);
    expect(error?.kind).toBe("auth");
    expect(error?.message).toBe("authentication required");

    const failure = classifyFailure({ exitCode: 1, stderrTail: "", errorEvents: errorEvents(events) });
    expect(failure.kind).toBe("auth");
    expect(failure.message).toContain("authentication required");
  });
});

describe("Antigravity buildRun", () => {
  const baseOpts = { message: "please edit", cwd: "/tmp/work", promptPath: "p", mode: "edit" as const };

  it("builds an edit-mode run with accept-edits and auto-update disabled", () => {
    const run = antigravityAdapter.buildRun(baseOpts);
    expect(run.cmd).toBe("agy-test-bin");
    expect(run.args).toEqual([
      "-p",
      "please edit",
      "--output-format",
      "stream-json",
      "--mode",
      "accept-edits",
    ]);
    expect(run.env).toMatchObject({ AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
    expect(run.stdin).toBeUndefined();
  });

  it("uses plan mode", () => {
    const run = antigravityAdapter.buildRun({ ...baseOpts, mode: "plan" });
    expect(run.args).toEqual(expect.arrayContaining(["--mode", "plan"]));
    expect(run.args).not.toContain("accept-edits");
  });

  it("adds --conversation for an existing session", () => {
    const run = antigravityAdapter.buildRun({ ...baseOpts, sessionId: "agy-1" });
    expect(run.args).toEqual(expect.arrayContaining(["--conversation", "agy-1"]));
  });

  it("passes an explicit model", () => {
    const run = antigravityAdapter.buildRun({ ...baseOpts, model: "gemini-4-hydrogen-high" });
    expect(run.args).toEqual(expect.arrayContaining(["--model", "gemini-4-hydrogen-high"]));
  });
});
