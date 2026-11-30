import type { AgentId } from "../core/types.js";
import { AGENT_IDS, isAgentId } from "../core/types.js";
import { antigravityAdapter } from "./antigravity.js";
import { claudeAdapter } from "./claude.js";
import { codexAdapter } from "./codex.js";
import { openCodeAdapter } from "./opencode.js";
import type { AgentAdapter } from "./types.js";

export { AGENT_IDS, isAgentId };

const adapters: Record<AgentId, AgentAdapter> = {
  opencode: openCodeAdapter,
  claude: claudeAdapter,
  codex: codexAdapter,
  antigravity: antigravityAdapter,
};

export function allAdapters(): AgentAdapter[] {
  return AGENT_IDS.map((id) => adapters[id]);
}

export function getAdapter(id: AgentId): AgentAdapter {
  return adapters[id];
}

export function clearAllAdapterCaches(): void {
  for (const adapter of allAdapters()) adapter.clearCache();
}
