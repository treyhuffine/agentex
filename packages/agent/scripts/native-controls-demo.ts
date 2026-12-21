/** Read a native saved conversation without inference; optionally fork an explicit boundary. */
import { parseArgs } from "node:util";
import { getProvider, sessionControls } from "../src/index.js";

const { values } = parseArgs({ options: {
  provider: { type: "string" }, session: { type: "string" }, cwd: { type: "string" },
  "fork-after-turn": { type: "string" }, "fork-after-message": { type: "string" },
  "fork-before-message": { type: "string" },
} });
if (!values.provider || !values.session) {
  console.error("Usage: pnpm demo:controls --provider <provider> --session <native-id> [--cwd <path>] [--fork-after-turn <id> | --fork-after-message <id> | --fork-before-message <id>]");
  process.exitCode = 2;
} else {
  const selections = [values["fork-after-turn"], values["fork-after-message"], values["fork-before-message"]].filter(Boolean);
  if (selections.length > 1) throw new Error("Choose one explicit fork boundary");
  const provider = getProvider(values.provider);
  if (!provider.createSession) throw new Error(`${provider.type} has no persistent session transport`);
  const session = await provider.createSession({ cwd: values.cwd, sessionParams: { sessionId: values.session } });
  try {
    const controls = sessionControls(session);
    console.log(JSON.stringify({ capabilities: controls.capabilities }, null, 2));
    const result = values["fork-after-turn"]
      ? await controls.fork({ kind: "turn", id: values["fork-after-turn"] })
      : values["fork-after-message"]
        ? await controls.fork({ kind: "message", id: values["fork-after-message"] })
        : values["fork-before-message"]
          ? await controls.fork({ kind: "before_message", id: values["fork-before-message"] })
          : await controls.snapshot();
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== "ok") process.exitCode = 2;
  } finally { await session.close(); }
}
