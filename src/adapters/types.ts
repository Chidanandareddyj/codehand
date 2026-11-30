import type { AgentId, AuthState, ErrorKind, Mode, NormalizedEvent } from "../core/types.js";

export type LoginMethod =
  | "chatgpt_device"
  | "github_copilot"
  | "claude_oauth"
  | "codex_device"
  | "antigravity_login"
  | "api_key_env";

export interface LoginMethodSpec {
  id: LoginMethod;
  label: string;
  kind: "browser" | "api_key";
  envName?: string;
}

export interface AdapterAuthStatus {
  state: AuthState;
  providers: string[];
  signedInProviders: string[];
  envProviders: string[];
  detail?: string;
}

export interface AdapterFailureInput {
  exitCode: number | null;
  signal?: string | null;
  spawnErrorCode?: string;
  stderrTail: string;
  errorEvents: Extract<NormalizedEvent, { t: "error" }>[];
}

export interface AdapterFailure {
  kind: ErrorKind;
  message: string;
  isProviderError?: boolean;
}

export interface ModelOption {
  id: string;
  label?: string;
  provider?: string;
  isDefault?: boolean;
  isFree?: boolean;
  source: "cli" | "cache" | "config" | "api" | "curated";
}

export interface AdapterDetectResult {
  installed: boolean;
  version?: string;
  path?: string;
  warning?: string;
}

export interface AdapterRun {
  cmd: string;
  args: string[];
  env: Record<string, string>;
  stdin?: string;
}

export interface AgentAdapter {
  id: AgentId;
  displayName: string;
  supportsFreeTier: boolean;
  detect(): Promise<AdapterDetectResult>;
  authStatus(): Promise<AdapterAuthStatus>;
  listModels(opts?: { refresh?: boolean }): Promise<ModelOption[]>;
  defaultModel(auth: AdapterAuthStatus): string | undefined;
  loginMethods(): LoginMethodSpec[];
  installHint(): string;
  installCommand(): { cmd: string; args: string[] } | null;
  loginCommand(method: LoginMethod): { cmd: string; args: string[] } | null;
  preamble(workdir: string, branch: string): string;
  buildRun(opts: {
    message: string;
    cwd: string;
    mode: Mode;
    model?: string;
    sessionId?: string;
    promptPath: string;
  }): AdapterRun;
  parseLine(line: string, stream?: "stdout" | "stderr"): NormalizedEvent[];
  classifyFailure(input: AdapterFailureInput): AdapterFailure;
  isFreeModel?(model?: string): boolean;
  clearCache(): void;
}
