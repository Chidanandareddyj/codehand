import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentId } from "../core/types.js";

export interface ResolvedBin {
  cmd: string;
  base: string[];
}

const DEFAULT_NAMES: Record<AgentId, string[]> = {
  opencode: ["opencode"],
  claude: ["claude"],
  codex: ["codex"],
  antigravity: ["agy"],
};

function firstEnv(names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name];
    if (value) return value;
  }
  return undefined;
}

function envKeys(agent: AgentId): { bin: string[]; pre: string[] } {
  if (agent === "antigravity") {
    return {
      bin: ["CODEHAND_ANTIGRAVITY_BIN", "CODEHAND_AGY_BIN"],
      pre: ["CODEHAND_ANTIGRAVITY_PRE_ARGS", "CODEHAND_AGY_PRE_ARGS"],
    };
  }
  const upper = agent.toUpperCase();
  return { bin: [`CODEHAND_${upper}_BIN`], pre: [`CODEHAND_${upper}_PRE_ARGS`] };
}

function extraCandidates(agent: AgentId): string[] {
  const home = os.homedir();
  const localApp = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
  const roaming = process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
  const names = DEFAULT_NAMES[agent];
  const dirs = [
    path.join(home, ".local", "bin"),
    path.join(roaming, "npm"),
    path.join(localApp, "agy", "bin"),
  ];
  const files: string[] = [];
  for (const dir of dirs) {
    for (const name of names) {
      files.push(path.join(dir, name));
      if (process.platform === "win32") {
        files.push(path.join(dir, `${name}.exe`));
        files.push(path.join(dir, `${name}.cmd`));
      }
    }
  }
  if (agent === "claude") {
    files.unshift(path.join(home, ".local", "bin", process.platform === "win32" ? "claude.exe" : "claude"));
  }
  if (agent === "antigravity") {
    files.unshift(
      path.join(localApp, "agy", "bin", process.platform === "win32" ? "agy.exe" : "agy"),
      path.join(home, ".local", "bin", "agy"),
    );
  }
  return files;
}

/** Resolve the CLI binary for an agent. Env overrides win so tests can inject fakes. */
export function resolveAgentBin(agent: AgentId): ResolvedBin {
  const keys = envKeys(agent);
  const override = firstEnv(keys.bin);
  if (override) {
    const pre = firstEnv(keys.pre) ?? "";
    return { cmd: override, base: pre.split("|").filter(Boolean) };
  }
  for (const candidate of extraCandidates(agent)) {
    try {
      if (fs.existsSync(candidate)) return { cmd: candidate, base: [] };
    } catch {
      /* ignore */
    }
  }
  return { cmd: DEFAULT_NAMES[agent][0] ?? agent, base: [] };
}
