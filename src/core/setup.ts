import spawn from "cross-spawn";
import fs from "node:fs";
import path from "node:path";
import { getAdapter } from "../adapters/registry.js";
import type { LoginMethod } from "../adapters/types.js";
import { codehandHome, newJobId, secretsPath } from "./config.js";
import { runCaptured } from "./proc.js";
import { buildChildEnv } from "./secrets.js";
import { type AgentId, type AuthState, err, isAgentId, ok, type Result } from "./types.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function adapterFor(agent?: string): Result<ReturnType<typeof getAdapter>> {
  if (!agent) return ok(getAdapter("opencode"));
  if (!isAgentId(agent)) return err("bad_input", "Agent must be opencode, claude, codex, or antigravity.");
  return ok(getAdapter(agent));
}

export async function installAgent(
  agent?: string,
): Promise<Result<{ installed: boolean; version?: string; pending?: boolean; hint?: string }>> {
  const resolved = adapterFor(agent);
  if (!resolved.ok) return resolved;
  const adapter = resolved.value;
  const command = adapter.installCommand();
  if (!command) {
    return err("bad_input", adapter.installHint());
  }
  const cmd = process.env.CODEHAND_INSTALL_BIN || command.cmd;
  const prefix = (process.env.CODEHAND_INSTALL_PRE_ARGS ?? "").split("|").filter(Boolean);
  const result = await runCaptured(cmd, [...prefix, ...command.args], { timeoutMs: 45_000 });
  if (result.timedOut) {
    return err("timeout", "Install took longer than 45s and was stopped. Run it again.");
  }
  if (result.code !== 0) {
    return err("unknown", (result.stderr || result.stdout || "Install failed.").trim().slice(0, 500));
  }
  adapter.clearCache();
  const detected = await adapter.detect();
  return ok({
    installed: detected.installed,
    version: detected.version,
    hint: adapter.installHint(),
  });
}

export async function startLogin(
  method: LoginMethod,
  agent?: string,
): Promise<Result<{ url: string; code: string; loginId: string; detail?: string }>> {
  const resolved = adapterFor(agent);
  if (!resolved.ok) return resolved;
  const adapter = resolved.value;
  const command = adapter.loginCommand(method);
  if (!command) {
    return err("bad_input", "API key sign-in does not use a browser flow. Use api_key_help.");
  }
  const loginId = `login_${newJobId()}`;
  const dir = path.join(codehandHome(), "logins");
  fs.mkdirSync(dir, { recursive: true });
  const logFile = path.join(dir, `${loginId}.log`);
  const fd = fs.openSync(logFile, "a");
  const child = spawn(command.cmd, command.args, {
    detached: process.platform !== "win32",
    stdio: ["ignore", fd, fd],
    windowsHide: true,
    env: buildChildEnv(),
  });
  const spawnState: { error: Error | null } = { error: null };
  child.on("error", (error) => {
    spawnState.error = error;
  });
  child.unref();
  fs.closeSync(fd);

  const deadline = Date.now() + 30_000;
  let url = "";
  let code = "";
  while (Date.now() < deadline) {
    if (spawnState.error) break;
    const text = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
    url = text.match(/https?:\/\/\S+/)?.[0]?.replace(/[),.]+$/, "") ?? url;
    code = text.match(/(?:code|Code)\s*[:：]\s*([A-Z0-9-]{4,})/)?.[1] ?? code;
    if (url && code) break;
    if (child.exitCode !== null && text.trim()) break;
    await sleep(400);
  }
  if (spawnState.error && !url && !code) {
    const errno = (spawnState.error as NodeJS.ErrnoException).code;
    if (errno === "ENOENT") {
      return err(
        "not_installed",
        `${adapter.displayName} could not be started. Is it installed and on PATH?`,
      );
    }
    return err("crashed", `Failed to start ${adapter.displayName} login (${spawnState.error.message}).`);
  }
  fs.writeFileSync(
    path.join(dir, `${loginId}.json`),
    JSON.stringify({ pid: child.pid, method, agent: adapter.id, url, code }, null, 2),
  );
  if (!url && !code) {
    const tail = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().slice(-500) : "";
    return err("auth", tail || "Sign-in did not print a link or code.");
  }
  return ok({
    url,
    code,
    loginId,
    detail: code ? undefined : "A code was not printed yet. Show the link and check again.",
  });
}

export async function checkLogin(agent?: string): Promise<
  Result<{
    agent: AgentId;
    auth: AuthState;
    providers: string[];
    signedInProviders: string[];
    envProviders: string[];
    detail?: string;
  }>
> {
  const resolved = adapterFor(agent);
  if (!resolved.ok) return resolved;
  const adapter = resolved.value;
  adapter.clearCache();
  const auth = await adapter.authStatus();
  return ok({
    agent: adapter.id,
    auth: auth.state,
    providers: auth.providers,
    signedInProviders: auth.signedInProviders,
    envProviders: auth.envProviders,
    ...(auth.detail ? { detail: auth.detail } : {}),
  });
}

export function apiKeyHelp(
  providerEnv?: string,
  agent?: string,
): { envName: string; secretsPath: string; agent?: AgentId } {
  const resolved = adapterFor(agent);
  const adapter = resolved.ok ? resolved.value : undefined;
  const fromMethod = adapter?.loginMethods().find((method) => method.kind === "api_key")?.envName;
  return {
    envName: providerEnv?.trim() || fromMethod || "ANTHROPIC_API_KEY",
    secretsPath: secretsPath(),
    ...(adapter ? { agent: adapter.id } : {}),
  };
}
