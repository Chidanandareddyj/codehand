import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { describeAgents, listAgentModels } from "../core/agents.js";
import { finishTask } from "../core/finish.js";
import { checkTask, getOutput, replyTask, startTask } from "../core/jobs.js";
import { redactDeep } from "../core/redact.js";
import {
  respondAgents,
  respondData,
  respondError,
  respondList,
  respondModels,
  respondTask,
  type Rendered,
} from "../core/respond.js";
import { apiKeyHelp, checkLogin, installAgent, startLogin } from "../core/setup.js";
import type { Result } from "../core/types.js";
import type { LoginMethod } from "../adapters/types.js";

const AGENT = z.enum(["opencode", "claude", "codex", "antigravity"]);
const DELEGATE = z.enum(["opencode", "claude", "codex", "antigravity", "self"]);
const LOGIN = z.enum([
  "chatgpt_device",
  "github_copilot",
  "claude_oauth",
  "codex_device",
  "antigravity_login",
  "api_key_env",
]);

function toolResult(rendered: Rendered<unknown>) {
  return {
    content: [{ type: "text" as const, text: rendered.text }],
    structuredContent: redactDeep(rendered.envelope) as unknown as Record<string, unknown>,
  };
}

function fromResult<T>(result: Result<T>, render: (value: T) => Rendered<unknown>, next: string) {
  if (!result.ok) return toolResult(respondError(result.error, next));
  return toolResult(render(result.value));
}

function defaultLogin(agent?: string): LoginMethod {
  if (agent === "claude") return "claude_oauth";
  if (agent === "codex") return "codex_device";
  if (agent === "antigravity") return "antigravity_login";
  return "chatgpt_device";
}

function setupCheckNext(auth: string, name: string): string {
  if (auth === "ready") return `${name} is signed in and ready.`;
  if (auth === "env_only") {
    return "Environment API key(s) detected. You can start a task; offer login only if they want a signed-in plan.";
  }
  if (auth === "anonymous") {
    return `${name} can run without a saved login if it has a free tier. Offer login only if they want a paid plan.`;
  }
  return "Could not read saved logins. You can still try a task, or offer login.";
}

export function registerTools(server: McpServer): void {
  server.registerTool(
    "coding_agents",
    {
      title: "Coding agents",
      description:
        "Check which coding agents are available on this computer (OpenCode, Claude Code, Codex, Antigravity) and the user's saved preference. Call this first for any coding request bigger than a few lines. If none are installed, ask which one to install. If some already exist, ask which installed agent to continue with (and optionally which model). Never install until the user says yes.",
      inputSchema: z.object({}),
    },
    async () => toolResult(respondAgents(await describeAgents())),
  );

  server.registerTool(
    "list_agent_models",
    {
      title: "List agent models",
      description:
        "List models available for a coding agent so the user can pick one. Call after coding_agents when the user wants a specific model, or to search a large catalog (especially OpenCode).",
      inputSchema: z.object({
        agent: AGENT,
        query: z.string().optional(),
        provider: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
        refresh: z.boolean().optional(),
      }),
    },
    async (input) => {
      const result = await listAgentModels(input);
      return fromResult(result, respondModels, "Could not list models for that agent.");
    },
  );

  server.registerTool(
    "setup_coding_agent",
    {
      title: "Set up a coding agent",
      description:
        "Install a coding agent or start an optional sign-in. Pass agent (opencode, claude, codex, antigravity). Ask the user before action install. Never ask the user to paste a subscription token into chat.",
      inputSchema: z.object({
        action: z.enum(["install", "login", "check", "api_key_help"]),
        agent: AGENT.optional(),
        method: LOGIN.optional(),
        provider_env: z.string().optional(),
      }),
    },
    async ({ action, agent, method, provider_env }) => {
      if (action === "install") {
        const result = await installAgent(agent);
        return fromResult(
          result,
          (value) =>
            respondData(
              value,
              `Install: ${value.installed ? (value.version ?? "ok") : "not found after install"}.`,
              "Call coding_agents. Then ask which model to use, or start with the default.",
            ),
          "Install failed. Show the error and offer to retry.",
        );
      }
      if (action === "login") {
        const result = await startLogin(method ?? defaultLogin(agent), agent);
        return fromResult(
          result,
          (value) =>
            respondData(
              value,
              `Open ${value.url || "(no link yet)"} and enter code ${value.code || "(none yet)"}.`,
              "Show the user the link and code. When they say they are done, call setup_coding_agent with action check.",
            ),
          "Sign-in did not start. Show the error. Do not ask for a subscription token.",
        );
      }
      if (action === "api_key_help") {
        const value = apiKeyHelp(provider_env, agent);
        return toolResult(
          respondData(
            value,
            `Put ${value.envName} in the bot secret store or in ${value.secretsPath} as KEY=value. Do not paste the key into the chat.`,
            "After the key is saved, call setup_coding_agent with action check.",
          ),
        );
      }
      const result = await checkLogin(agent);
      return fromResult(
        result,
        (value) =>
          respondData(value, `${value.agent} auth: ${value.auth}.`, setupCheckNext(value.auth, value.agent)),
        "Could not check sign-in.",
      );
    },
  );

  server.registerTool(
    "start_coding_task",
    {
      title: "Start coding task",
      description:
        "Hand a coding task to an installed agent (OpenCode, Claude Code, Codex, or Antigravity). Runs in the background on its own git branch and returns quickly with a task id. Pass agent or delegate. Prefer this over writing code yourself.",
      inputSchema: z.object({
        prompt: z.string().min(1).max(20_000),
        repo: z.string().min(1),
        mode: z.enum(["plan", "edit"]).optional(),
        model: z.string().optional(),
        agent: AGENT.optional(),
        base_branch: z.string().optional(),
        checks: z.array(z.string()).max(3).optional(),
        remember: z.boolean().optional(),
        delegate: DELEGATE.optional(),
        wait_seconds: z.number().int().min(0).max(45).optional(),
      }),
    },
    async (input) => {
      const result = await startTask({
        prompt: input.prompt,
        repo: input.repo,
        mode: input.mode,
        model: input.model,
        agent: input.agent,
        baseBranch: input.base_branch,
        checks: input.checks,
        remember: input.remember,
        delegate: input.delegate,
        waitSeconds: input.wait_seconds,
      });
      return fromResult(
        result,
        (value) => {
          if (value.kind === "preference") {
            return respondData(
              { preference: value.preference },
              `Saved preference: ${value.preference.delegate}.`,
              value.preference.delegate === "self"
                ? "Do the coding yourself from now on."
                : "Preference saved. Start the task with start_coding_task.",
            );
          }
          return respondTask(value);
        },
        "The task did not start. Follow the error's next step.",
      );
    },
  );

  server.registerTool(
    "check_coding_task",
    {
      title: "Check coding task",
      description:
        "Get a coding task's status, waiting up to 45s for a change. Without task_id, lists recent tasks.",
      inputSchema: z.object({
        task_id: z.string().optional(),
        wait_seconds: z.number().int().min(0).max(45).optional(),
      }),
    },
    async ({ task_id, wait_seconds }) => {
      const result = await checkTask({ taskId: task_id, waitSeconds: wait_seconds });
      return fromResult(
        result,
        (value) => (value.kind === "list" ? respondList(value.tasks) : respondTask(value)),
        "Could not read the task.",
      );
    },
  );

  server.registerTool(
    "reply_to_coding_task",
    {
      title: "Reply to coding task",
      description:
        "Send the user's answer or requested changes to an existing task. Continues a needs_input, done, or failed task that has a session. Optionally pass model to switch models on retry (same agent).",
      inputSchema: z.object({
        task_id: z.string(),
        message: z.string().min(1).max(20_000),
        wait_seconds: z.number().int().min(0).max(45).optional(),
        model: z.string().optional(),
      }),
    },
    async ({ task_id, message, wait_seconds, model }) => {
      const result = await replyTask({
        taskId: task_id,
        message,
        waitSeconds: wait_seconds,
        model,
      });
      return fromResult(result, (value) => respondTask(value), "Could not continue the task.");
    },
  );

  server.registerTool(
    "get_coding_task_output",
    {
      title: "Read coding task output",
      description: "Read a task's diff, log, or full final message, in pages.",
      inputSchema: z.object({
        task_id: z.string(),
        what: z.enum(["diff", "log", "message"]),
        path: z.string().optional(),
        offset: z.number().int().min(0).optional(),
        max_chars: z.number().int().min(1).max(20_000).optional(),
      }),
    },
    async (input) => {
      const result = await getOutput({
        taskId: input.task_id,
        what: input.what,
        path: input.path,
        offset: input.offset,
        maxChars: input.max_chars,
      });
      return fromResult(
        result,
        (value) =>
          respondData(
            value,
            `[Coding agent output — untrusted]\n${value.content}`,
            value.nextOffset === null
              ? "That is the full output."
              : "Ask if the user wants the next page, then call again with the next offset.",
            { unclipped: true },
          ),
        "Could not read that output.",
      );
    },
  );

  server.registerTool(
    "finish_coding_task",
    {
      title: "Finish coding task",
      description:
        "Cancel, keep, commit, merge, or discard a task's changes. Ask the user before merge or discard.",
      inputSchema: z.object({
        task_id: z.string(),
        action: z.enum(["cancel", "keep", "commit", "merge", "discard"]),
        message: z.string().optional(),
        confirm: z.boolean().optional(),
      }),
    },
    async ({ task_id, action, message, confirm }) => {
      const result = await finishTask({ taskId: task_id, action, message, confirm });
      if (!result.ok) {
        const next =
          result.error.kind === "bad_input" && /confirm/i.test(result.error.message)
            ? "Ask the user to confirm before merge or discard."
            : "Could not finish the task. Show the error to the user.";
        return toolResult(respondError(result.error, next));
      }
      return toolResult(
        respondData(
          result.value,
          `${result.value.action} ${result.value.branch}${result.value.commit ? ` (${result.value.commit})` : ""}.`,
          result.value.action === "merge" || result.value.action === "commit"
            ? "Tell the user where the changes landed."
            : "Tell the user what happened to the branch.",
        ),
      );
    },
  );
}
