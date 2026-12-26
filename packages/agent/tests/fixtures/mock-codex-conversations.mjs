#!/usr/bin/env node
// A Codex app-server that keeps one saved thread, for the conversation operations.
// MOCK_CODEX_LOG gets every request. MOCK_CODEX_OPTIONS is JSON:
// { turns, legacy, goal, old, refuse: { method: message }, break: method, silentAbout: method }
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const options = JSON.parse(process.env.MOCK_CODEX_OPTIONS ?? "{}");
const out = process.argv.indexOf("--out");
if (out > 0) {
  const dir = process.argv[out + 1];
  const methods = ["thread/read", "thread/turns/list", "thread/fork"];
  mkdirSync(join(dir, "v2"));
  writeFileSync(join(dir, "ClientRequest.ts"), methods.map((method) => `{ "method": "${method}" }`).join(" | "));
  writeFileSync(join(dir, "v2", "ThreadReadParams.ts"), "threadId: string");
  writeFileSync(join(dir, "v2", "ThreadTurnsListParams.ts"), "itemsView?: TurnItemsView");
  writeFileSync(join(dir, "v2", "ThreadForkParams.ts"), `excludeTurns?: boolean${options.old ? "" : ", lastTurnId?: string, deferGoalContinuation?: boolean"}`);
  process.exit(0);
}

const turns = (options.turns ?? ["one", "two", "three"]).map((text, index) => ({
  id: `turn-${index + 1}`,
  items: [{ type: "userMessage", id: `u-${index + 1}`, content: [{ type: "text", text }] }, { type: "agentMessage", id: `a-${index + 1}`, text: "answer" }],
}));
const thread = (params) => ({ id: params.threadId, cwd: "/saved/folder", historyMode: options.legacy ? "legacy" : "paginated", ephemeral: false });
const answers = {
  initialize: () => ({ userAgent: `codex/0.177.3-${process.env.MOCK_CODEX_OPTIONS?.length ?? 0}` }),
  "thread/read": (params) => ({ thread: { ...thread(params), ...(params.includeTurns ? { turns } : {}) } }),
  // One turn a page, to go through paging.
  "thread/turns/list": (params) => {
    const at = Number(params.cursor ?? 0);
    const page = turns.slice(at, at + 1).map((turn) => params.itemsView === "full" ? { ...turn, itemsView: "full" } : { id: turn.id, items: [], itemsView: params.itemsView });
    return { data: page, nextCursor: at + 1 < turns.length ? String(at + 1) : null };
  },
  "thread/goal/get": () => ({ goal: options.goal ? { status: options.goal } : null }),
  "thread/fork": () => ({ thread: { id: "forked" } }),
};
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (process.env.MOCK_CODEX_LOG) appendFileSync(process.env.MOCK_CODEX_LOG, `${JSON.stringify({ method, params })}\n`);
  const refusal = options.refuse?.[method];
  const reply = options.silentAbout === method ? { result: {} } : options.break === method ? { error: { code: -32603, message: "database is locked" } } : refusal ? { error: { code: -32600, message: refusal } } : answers[method] ? { result: answers[method](params) } : { error: { code: -32601, message: "Method not found" } };
  process.stdout.write(`${JSON.stringify({ id, ...reply })}\n`);
});
