import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

async function record(method, sessionId, options) {
  const home = process.env.CLAUDE_CONFIG_DIR;
  await appendFile(join(home, "calls.jsonl"), JSON.stringify({ method, sessionId, options, cwd: process.cwd(), home, pid: process.pid }) + "\n");
  if (process.env.AGENTEX_TEST_HISTORY_CRASH === "1") process.exit(1);
  if (process.env.AGENTEX_TEST_HISTORY_HANG === "1") await new Promise(() => { setInterval(() => {}, 1000); });
  return home;
}

export async function getSessionMessages(sessionId, options) {
  const home = await record("getSessionMessages", sessionId, options);
  return JSON.parse(await readFile(join(home, sessionId + ".json"), "utf8"));
}

export async function forkSession(sessionId, options) {
  const home = await record("forkSession", sessionId, options);
  const messages = JSON.parse(await readFile(join(home, sessionId + ".json"), "utf8"));
  const index = options.upToMessageId ? messages.findIndex(message => message.uuid === options.upToMessageId) : messages.length - 1;
  if (index < 0) throw new Error("upToMessageId matches no message in the transcript");
  const newId = sessionId + "-fork";
  await writeFile(join(home, newId + ".json"), JSON.stringify(messages.slice(0, index + 1)));
  return { sessionId: newId };
}
