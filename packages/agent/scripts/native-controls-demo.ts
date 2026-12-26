/** Read a saved conversation's turns, and optionally fork it. Never runs the model. */
import { parseArgs } from "node:util";
import { getProvider, providerConversations, type ForkPoint } from "../src/index.js";

const { values } = parseArgs({ options: {
  provider: { type: "string" }, session: { type: "string" }, cwd: { type: "string" },
  fork: { type: "boolean" }, "fork-before": { type: "string" }, "fork-after": { type: "string" },
} });
const points: ForkPoint[] = [
  ...(values.fork ? [{ kind: "latest" as const }] : []),
  ...(values["fork-before"] ? [{ kind: "before_turn" as const, turnId: values["fork-before"] }] : []),
  ...(values["fork-after"] ? [{ kind: "after_turn" as const, turnId: values["fork-after"] }] : []),
];
if (!values.provider || !values.session || points.length > 1) {
  console.error("Usage: pnpm demo:controls --provider <provider> --session <id> [--cwd <folder>] [--fork | --fork-before <turn> | --fork-after <turn>]");
  process.exitCode = 2;
} else {
  const conversations = providerConversations(getProvider(values.provider));
  // Your terminal's environment, so a custom CODEX_HOME or CLAUDE_CONFIG_DIR applies.
  const ctx = { cwd: values.cwd, env: process.env as Record<string, string> };
  const failed = (result: object) => { console.error(JSON.stringify(result, null, 2)); process.exitCode = 1; };
  if (points[0]) {
    const fork = await conversations.fork(values.session, points[0], ctx);
    if (fork.status === "ok") console.log(fork.value.sessionId);
    else failed(fork);
  } else {
    const saved = await conversations.read(values.session, ctx);
    if (saved.status !== "ok") failed(saved);
    else {
      for (const turn of saved.value.turns) console.log(`${turn.id}  ${(turn.prompt ?? "(no text)").replace(/\s+/g, " ").slice(0, 80)}`);
      if (!saved.value.complete) console.log("Some turns aren't listed.");
    }
  }
}
