import fs from "node:fs";

const args = process.argv.slice(2);
const scenario = process.env.FAKE_CODEX_SCENARIO ?? "done";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

if (process.env.FAKE_CODEX_RECORD) {
  fs.appendFileSync(process.env.FAKE_CODEX_RECORD, `${JSON.stringify(args)}\n`);
}

if (args.includes("--version")) {
  process.stdout.write("codex-cli 0.172.0\n");
  process.exit(0);
}

if (args[0] === "login" && args[1] === "status") {
  process.stdout.write("Logged in using ChatGPT\n");
  process.exit(0);
}

if (args[0] !== "exec") {
  process.stderr.write(`unexpected args ${args.join(" ")}\n`);
  process.exit(2);
}

function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

const resumed = args[1] === "resume";
const session =
  (resumed && args.find((arg) => uuid.test(arg))) ||
  process.env.FAKE_CODEX_SESSION ||
  "11111111-2222-3333-4444-555555555555";

if (args.at(-1) === "-") {
  fs.readFileSync(0, "utf8");
}

emit({ type: "thread.started", thread_id: session });

if (scenario === "fail_quota") {
  emit({ type: "error", message: "Quota exceeded: you have hit your usage limit." });
  process.exit(1);
}

if (scenario === "fail_model") {
  emit({ type: "error", message: "Model unavailable: gpt-codex-unknown." });
  process.exit(1);
}

emit({
  type: "item.completed",
  item: {
    type: "agent_message",
    text: scenario === "needs_input" ? "NEEDS_INPUT: Should foo be async?" : "SUMMARY:\n- Changed foo.ts",
  },
});
emit({ type: "turn.completed", usage: { input_tokens: 20, output_tokens: 8 } });
