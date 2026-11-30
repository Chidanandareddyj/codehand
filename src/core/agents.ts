import type { LoginMethodSpec, ModelOption } from "../adapters/types.js";
import { allAdapters, getAdapter } from "../adapters/registry.js";
import { getFreeQuotaExhausted, getUnavailableModels } from "./agentstate.js";
import { getPreference } from "./prefs.js";
import { err, ok, type AgentId, type AuthState, type Preference, type Result } from "./types.js";

const PREVIEW_MODELS = 8;

export interface AgentDescription {
  id: AgentId;
  name: string;
  installed: boolean;
  version?: string;
  auth: AuthState | "not_installed";
  providers: string[];
  signedInProviders: string[];
  envProviders: string[];
  models: string[];
  modelCount: number;
  defaultModel?: string;
  loginMethods: LoginMethodSpec[];
  freeTier: boolean;
  freeTierStatus: "available" | "exhausted" | "unknown" | "not_installed";
  freeTierDetail?: string;
  unavailableModels?: string[];
  warning?: string;
}

export interface ModelList {
  agent: AgentId;
  name: string;
  defaultModel?: string;
  total: number;
  shown: number;
  models: ModelOption[];
  unavailableModels: string[];
}

async function describeOne(adapter: ReturnType<typeof getAdapter>): Promise<AgentDescription> {
  const [detected, auth, models] = await Promise.all([
    adapter.detect(),
    adapter.authStatus(),
    adapter.listModels().catch(() => [] as ModelOption[]),
  ]);
  const freeQuota = getFreeQuotaExhausted(adapter.id);
  const unavailableModels = Object.keys(getUnavailableModels(adapter.id));
  const defaultModel = detected.installed ? adapter.defaultModel(auth) : undefined;

  let freeTier = false;
  let freeTierStatus: AgentDescription["freeTierStatus"] = "not_installed";
  let freeTierDetail: string | undefined;

  if (!detected.installed) {
    freeTierStatus = "not_installed";
  } else if (!adapter.supportsFreeTier) {
    freeTierStatus = "not_installed";
    freeTierDetail = auth.detail;
  } else if (freeQuota) {
    freeTierStatus = "exhausted";
    freeTierDetail = freeQuota.reason;
  } else if (auth.state === "unknown") {
    freeTierStatus = "unknown";
    freeTierDetail = auth.detail;
  } else {
    freeTier = true;
    freeTierStatus = "available";
    freeTierDetail = auth.detail;
  }

  const warnings = [
    detected.warning,
    adapter.supportsFreeTier && freeQuota ? `Free tier quota exhausted: ${freeQuota.reason}` : undefined,
  ].filter(Boolean);

  return {
    id: adapter.id,
    name: adapter.displayName,
    installed: detected.installed,
    version: detected.version,
    auth: detected.installed ? auth.state : "not_installed",
    providers: detected.installed ? auth.providers : [],
    signedInProviders: detected.installed ? auth.signedInProviders : [],
    envProviders: detected.installed ? auth.envProviders : [],
    models: detected.installed ? models.slice(0, PREVIEW_MODELS).map((model) => model.id) : [],
    modelCount: detected.installed ? models.length : 0,
    ...(defaultModel ? { defaultModel } : {}),
    loginMethods: adapter.loginMethods(),
    freeTier,
    freeTierStatus,
    ...(freeTierDetail ? { freeTierDetail } : {}),
    ...(unavailableModels.length > 0 ? { unavailableModels } : {}),
    ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
  };
}

export async function describeAgents(): Promise<{
  agents: AgentDescription[];
  preference: Preference | null;
}> {
  const agents = await Promise.all(allAdapters().map(describeOne));
  return { agents, preference: getPreference() };
}

export async function listAgentModels(input: {
  agent: AgentId;
  query?: string;
  provider?: string;
  limit?: number;
  refresh?: boolean;
}): Promise<Result<ModelList>> {
  const adapter = getAdapter(input.agent);
  const detected = await adapter.detect();
  if (!detected.installed) {
    return err("not_installed", `${adapter.displayName} is not installed.`);
  }
  const auth = await adapter.authStatus();
  const all = await adapter.listModels({ refresh: input.refresh }).catch(() => [] as ModelOption[]);
  const query = input.query?.trim().toLowerCase();
  const provider = input.provider?.trim().toLowerCase();
  const filtered = all.filter((model) => {
    if (
      provider &&
      (model.provider ?? "").toLowerCase() !== provider &&
      !model.id.toLowerCase().includes(provider)
    ) {
      return false;
    }
    if (!query) return true;
    const hay = `${model.id} ${model.label ?? ""} ${model.provider ?? ""}`.toLowerCase();
    return hay.includes(query);
  });
  const rawLimit = input.limit ?? 30;
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 30;
  const unavailableModels = Object.keys(getUnavailableModels(input.agent));
  return ok({
    agent: input.agent,
    name: adapter.displayName,
    defaultModel: adapter.defaultModel(auth),
    total: filtered.length,
    shown: Math.min(filtered.length, limit),
    models: filtered.slice(0, limit),
    unavailableModels,
  });
}
