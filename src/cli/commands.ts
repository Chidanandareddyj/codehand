import { Command } from "commander";
import type { LoginMethod } from "../adapters/types.js";
import { describeAgents, listAgentModels } from "../core/agents.js";
import { finishTask, gc, type FinishAction } from "../core/finish.js";
import { checkTask, getOutput, replyTask, startTask } from "../core/jobs.js";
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
import { installSkill } from "../core/skill.js";
import type { Result } from "../core/types.js";

function emit(rendered: Rendered<unknown>, json: boolean): void {
  process.stdout.write(`${json ? JSON.stringify(rendered.envelope, null, 2) : rendered.text}\n`);
  if (!rendered.envelope.ok) process.exitCode = 1;
}

function emitResult<T>(
  result: Result<T>,
  json: boolean,
  render: (value: T) => Rendered<unknown>,
  next: string,
): void {
  emit(result.ok ? render(result.value) : respondError(result.error, next), json);
}

function setupCheckNext(auth: string, name: string): string {
  if (auth === "ready") return `${name} is signed in and ready.`;
  if (auth === "env_only") {
    return "Environment API key(s) detected. You can start a task; offer login only if they want a signed-in plan.";
  }
  if (auth === "anonymous") return "Ready without a saved login. Login is optional if a free tier exists.";
  if (auth === "unknown") return "Could not read saved logins. You can still try a task, or offer login.";
  return "Continue when you want to start a task.";
}

function defaultLogin(agent?: string): LoginMethod {
  if (agent === "claude") return "claude_oauth";
  if (agent === "codex") return "codex_device";
  if (agent === "antigravity") return "antigravity_login";
  return "chatgpt_device";
}

export async function runCli(argv = process.argv): Promise<void> {
  const program = new Command();
  program
    .name("codehand")
    .description("Hand coding tasks to OpenCode, Claude Code, Codex, or Antigravity on this computer.")
    .showHelpAfterError();

  program
    .command("agents")
    .option("--json")
    .action(async (opts: { json?: boolean }) => {
      emit(respondAgents(await describeAgents()), Boolean(opts.json));
    });

  program
    .command("models")
    .argument("<agent>", "opencode, claude, codex, or antigravity")
    .option("--query <query>")
    .option("--provider <provider>")
    .option("--limit <n>", "30")
    .option("--refresh")
    .option("--json")
    .action(
      async (
        agent: string,
        opts: { query?: string; provider?: string; limit?: string; refresh?: boolean; json?: boolean },
      ) => {
        if (agent !== "opencode" && agent !== "claude" && agent !== "codex" && agent !== "antigravity") {
          emit(
            respondError(
              { kind: "bad_input", message: "Agent must be opencode, claude, codex, or antigravity." },
              "Pass a supported agent id.",
            ),
            Boolean(opts.json),
          );
          return;
        }
        emitResult(
          await listAgentModels({
            agent,
            query: opts.query,
            provider: opts.provider,
            limit: opts.limit !== undefined ? Number(opts.limit) : undefined,
            refresh: Boolean(opts.refresh),
          }),
          Boolean(opts.json),
          respondModels,
          "Could not list models.",
        );
      },
    );

  program
    .command("setup")
    .argument("<action>", "install, login, check, or api-key-help")
    .option("--agent <agent>", "opencode, claude, codex, or antigravity", "opencode")
    .option(
      "--method <method>",
      "chatgpt_device, github_copilot, claude_oauth, codex_device, antigravity_login, or api_key_env",
    )
    .option("--provider <name>", "environment variable for an API key")
    .option("--json")
    .action(
      async (
        action: string,
        opts: { agent?: string; method?: string; provider?: string; json?: boolean },
      ) => {
        const json = Boolean(opts.json);
        const agent = opts.agent;
        if (action === "install") {
          emitResult(
            await installAgent(agent),
            json,
            (value) =>
              respondData(
                value,
                `Installed: ${value.installed}`,
                "Call codehand agents. Then pick a model or start a task.",
              ),
            "Install failed.",
          );
          return;
        }
        if (action === "login") {
          emitResult(
            await startLogin((opts.method as LoginMethod | undefined) ?? defaultLogin(agent), agent),
            json,
            (value) =>
              respondData(
                value,
                `Open ${value.url} and enter ${value.code}.`,
                "Check again after the user approves.",
              ),
            "Sign-in failed.",
          );
          return;
        }
        if (action === "api-key-help" || action === "api_key_help") {
          const value = apiKeyHelp(opts.provider, agent);
          emit(
            respondData(
              value,
              `Write ${value.envName}=... to ${value.secretsPath}`,
              "Then run codehand setup check.",
            ),
            json,
          );
          return;
        }
        emitResult(
          await checkLogin(agent),
          json,
          (value) => respondData(value, `Auth: ${value.auth}`, setupCheckNext(value.auth, value.agent)),
          "Could not check auth.",
        );
      },
    );

  program
    .command("start")
    .requiredOption("--repo <repo>")
    .requiredOption("--prompt <prompt>")
    .option("--mode <mode>", "plan or edit", "edit")
    .option("--model <model>")
    .option("--agent <agent>", "opencode, claude, codex, or antigravity")
    .option("--base-branch <branch>")
    .option(
      "--check <cmd>",
      "command to run after a successful edit",
      (value: string, prev: string[]) => [...prev, value],
      [] as string[],
    )
    .option("--remember")
    .option("--delegate <delegate>", "opencode, claude, codex, antigravity, or self")
    .option("--wait <seconds>", "20")
    .option("--json")
    .action(async (opts) => {
      const result = await startTask({
        prompt: opts.prompt,
        repo: opts.repo,
        mode: opts.mode === "plan" ? "plan" : "edit",
        model: opts.model,
        agent: opts.agent,
        baseBranch: opts.baseBranch,
        checks: opts.check,
        remember: Boolean(opts.remember),
        delegate: opts.delegate,
        waitSeconds: Number(opts.wait),
      });
      emitResult(
        result,
        Boolean(opts.json),
        (value) =>
          value.kind === "preference"
            ? respondData(
                { preference: value.preference },
                "Preference saved.",
                "Start a task when you are ready.",
              )
            : respondTask(value),
        "Could not start the task.",
      );
    });

  program
    .command("check")
    .argument("[taskId]")
    .option("--wait <seconds>", "30")
    .option("--json")
    .action(async (taskId: string | undefined, opts: { wait?: string; json?: boolean }) => {
      const result = await checkTask({ taskId, waitSeconds: Number(opts.wait) });
      emitResult(
        result,
        Boolean(opts.json),
        (value) => (value.kind === "list" ? respondList(value.tasks) : respondTask(value)),
        "Could not check the task.",
      );
    });

  program
    .command("reply")
    .argument("<taskId>")
    .argument("<message>")
    .option("--model <model>")
    .option("--wait <seconds>", "20")
    .option("--json")
    .action(
      async (taskId: string, message: string, opts: { model?: string; wait?: string; json?: boolean }) => {
        emitResult(
          await replyTask({
            taskId,
            message,
            waitSeconds: Number(opts.wait),
            model: opts.model,
          }),
          Boolean(opts.json),
          (value) => respondTask(value),
          "Could not reply.",
        );
      },
    );

  program
    .command("output")
    .argument("<taskId>")
    .option("--diff")
    .option("--log")
    .option("--message")
    .option("--path <path>")
    .option("--offset <n>", "0")
    .option("--max-chars <n>", "8000")
    .option("--json")
    .action(async (taskId: string, opts) => {
      const json = Boolean(opts.json);
      const offset = Number(opts.offset);
      const maxChars = Number(opts.maxChars);
      if (!Number.isFinite(offset) || offset < 0) {
        emit(
          respondError(
            { kind: "bad_input", message: "offset must be a non-negative number" },
            "Pass a non-negative --offset.",
          ),
          json,
        );
        return;
      }
      if (!Number.isFinite(maxChars) || maxChars < 1) {
        emit(
          respondError(
            { kind: "bad_input", message: "max-chars must be a positive number" },
            "Pass a positive --max-chars.",
          ),
          json,
        );
        return;
      }
      const what = opts.log ? "log" : opts.message ? "message" : "diff";
      emitResult(
        await getOutput({
          taskId,
          what,
          path: opts.path,
          offset,
          maxChars,
        }),
        json,
        (value) =>
          respondData(
            value,
            value.content,
            value.nextOffset === null ? "End of output." : "Pass --offset to continue.",
            { unclipped: true },
          ),
        "Could not read output.",
      );
    });

  program
    .command("finish")
    .argument("<taskId>")
    .option("--cancel")
    .option("--keep")
    .option("--commit")
    .option("--merge")
    .option("--discard")
    .option("-m, --message <message>")
    .option("--confirm")
    .option("--json")
    .action(async (taskId: string, opts) => {
      const action: FinishAction = opts.cancel
        ? "cancel"
        : opts.keep
          ? "keep"
          : opts.merge
            ? "merge"
            : opts.discard
              ? "discard"
              : "commit";
      emitResult(
        await finishTask({ taskId, action, message: opts.message, confirm: Boolean(opts.confirm) }),
        Boolean(opts.json),
        (value) => respondData(value, `${value.action} ${value.branch}`, "Done."),
        "Could not finish.",
      );
    });

  program
    .command("gc")
    .option("--days <days>", "7")
    .option("--json")
    .action(async (opts: { days?: string; json?: boolean }) => {
      const json = Boolean(opts.json);
      const days = Number(opts.days);
      if (!Number.isFinite(days) || days <= 0) {
        emit(
          respondError(
            { kind: "bad_input", message: "days must be a positive number" },
            "Pass a positive --days value.",
          ),
          json,
        );
        return;
      }
      const removed = await gc(days);
      emit(
        respondData(removed, `Removed ${removed.removed.length} old task(s).`, "Nothing else to clean."),
        json,
      );
    });

  program
    .command("install-skill")
    .option("--target <dir>")
    .option("--json")
    .action((opts: { target?: string; json?: boolean }) => {
      emitResult(
        installSkill(opts.target),
        Boolean(opts.json),
        (value) => respondData(value, value.files.join("\n"), "Follow CODEHAND.md for coding tasks."),
        "Could not install the skill.",
      );
    });

  await program.parseAsync(argv);
}
