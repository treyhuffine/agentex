#!/usr/bin/env node
// `pi --mode rpc`, as far as forking a saved conversation needs it.
// MOCK_PI: "cancel" (an extension refuses), "unwritten" (names a file it never writes), "old", "hang".
import { appendFileSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const mode = process.env.MOCK_PI;
const after = (flag) => process.argv[process.argv.indexOf(flag) + 1];
if (process.env.MOCK_PI_LOG) appendFileSync(process.env.MOCK_PI_LOG, `${JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() })}\n`);
const target = join(after("--session-dir"), "forked.jsonl");
let file = after("--session");
if (process.argv.includes("--fork")) { copyFileSync(after("--fork"), target); file = target; }
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, type, ...params } = JSON.parse(line);
  if (process.env.MOCK_PI_LOG) appendFileSync(process.env.MOCK_PI_LOG, `${JSON.stringify({ type, ...params })}\n`);
  if (mode === "hang") return;
  const answer = (data) => process.stdout.write(`${JSON.stringify({ id, type: "response", command: type, success: true, data })}\n`);
  if (mode === "old") return process.stdout.write(`${JSON.stringify({ id, type: "response", command: type, success: false, error: `Unknown command: ${type}` })}\n`);
  if (type === "fork") {
    if (mode === "cancel") return answer({ cancelled: true });
    if (mode !== "unwritten") copyFileSync(file, target);
    file = target;
    return answer({ text: "", cancelled: false });
  }
  answer({ sessionFile: file });
});
