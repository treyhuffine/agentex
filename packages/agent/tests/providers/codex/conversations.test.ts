import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getProvider, providerConversations, type ForkPoint } from "../../../src/index.js";
import { readCodexConversation, type CodexRequest } from "../../../src/providers/codex/conversations.js";

const command = resolve(import.meta.dirname, "../../fixtures/mock-codex-conversations.mjs");
const conversations = providerConversations(getProvider("codex"));
const temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

async function peer(options: object = {}) {
  const dir = await mkdtemp(join(tmpdir(), "agentex-codex-conversations-"));
  temporary.push(dir);
  const log = join(dir, "log.jsonl");
  const ctx = { env: { MOCK_CODEX_OPTIONS: JSON.stringify(options), MOCK_CODEX_LOG: log }, config: { command } };
  const sent = async (method: string) => (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line)).filter((request) => request.method === method).map((request) => request.params);
  return { ctx, sent };
}

describe("Codex conversations", () => {
  it("reads every page into turns", async () => {
    const { ctx, sent } = await peer();
    expect(await conversations.read("saved", ctx)).toMatchObject({ status: "ok", value: { sessionId: "saved", complete: true, turns: [
      { id: "turn-1", prompt: "one", messageIds: ["u-1", "a-1"] }, { id: "turn-2", prompt: "two" }, { id: "turn-3", prompt: "three" },
    ] } });
    expect(await sent("thread/turns/list")).toHaveLength(3);
    const old = await peer({ legacy: true, turns: ["old"] });
    expect(await conversations.read("saved", old.ctx)).toMatchObject({ status: "ok", value: { complete: true, turns: [{ id: "turn-1", prompt: "old" }] } });
  });

  it.each<[ForkPoint, string | undefined]>([
    [{ kind: "latest" }, undefined], [{ kind: "after_turn", turnId: "turn-1" }, "turn-1"], [{ kind: "before_turn", turnId: "turn-3" }, "turn-2"],
  ])("forks at %j in the conversation's own folder, without waking its goal", async (point, lastTurnId) => {
    const { ctx, sent } = await peer();
    expect(await conversations.fork("saved", point, ctx)).toEqual({ status: "ok", value: { sessionId: "forked" } });
    expect(await sent("thread/fork")).toEqual([{ threadId: "saved", excludeTurns: true, cwd: "/saved/folder", ...(lastTurnId ? { lastTurnId } : {}), deferGoalContinuation: true }]);
  });

  it("checks the turn before it forks", async () => {
    const { ctx, sent } = await peer();
    expect(await conversations.fork("saved", { kind: "after_turn", turnId: "missing" }, ctx)).toMatchObject({ status: "rejected", code: "invalid_boundary" });
    expect(await conversations.fork("saved", { kind: "before_turn", turnId: "turn-1" }, ctx)).toMatchObject({ status: "rejected", code: "invalid_boundary" });
    expect(await sent("thread/fork")).toEqual([]);
  });

  it("does only what an older version can", async () => {
    const old = await peer({ old: true });
    expect(await conversations.fork("saved", { kind: "after_turn", turnId: "turn-1" }, old.ctx)).toMatchObject({ status: "unsupported" });
    expect(await conversations.fork("saved", { kind: "latest" }, old.ctx)).toMatchObject({ status: "ok" });
    // It would start on an active goal at once, which is the model running unasked.
    const working = await peer({ old: true, goal: "active" });
    expect(await conversations.fork("saved", { kind: "latest" }, working.ctx)).toMatchObject({ status: "unsupported", reason: expect.stringContaining("goal") });
    expect(await working.sent("thread/fork")).toEqual([]);
  });

  it("on an older version, forks only when it knows no goal is on", async () => {
    for (const none of [
      { refuse: { "thread/goal/get": "goals feature is disabled" } }, { refuse: { "thread/goal/get": "Method not found" } }, { goal: "paused" }, { goal: "complete" },
    ]) {
      const { ctx } = await peer({ old: true, ...none });
      expect(await conversations.fork("saved", { kind: "latest" }, ctx)).toMatchObject({ status: "ok" });
    }
    for (const [unsure, outcome] of [
      [{ break: "thread/goal/get" }, { status: "failed", reason: "database is locked" }],
      [{ refuse: { "thread/goal/get": "thread not loaded: saved" } }, { status: "rejected", code: "not_found" }],
      [{ refuse: { "thread/goal/get": "Invalid request" } }, { status: "failed", reason: "Invalid request" }],
      [{ goal: "pursuing" }, { status: "unsupported" }],
      [{ goal: "some new status" }, { status: "unsupported" }],
      [{ silentAbout: "thread/goal/get" }, { status: "failed", reason: "Codex didn't say whether the conversation has a goal" }],
    ] as const) {
      const { ctx, sent } = await peer({ old: true, ...unsure });
      expect(await conversations.fork("saved", { kind: "latest" }, ctx)).toMatchObject(outcome);
      expect(await sent("thread/fork")).toEqual([]);
    }
  });

  it("reports what Codex refused, and that nothing changed", async () => {
    const missing = await peer({ refuse: { "thread/read": "no rollout found for thread id saved" } });
    expect(await conversations.read("saved", missing.ctx)).toMatchObject({ status: "rejected", code: "not_found" });
    const refused = await peer({ refuse: { "thread/fork": "disk is full" } });
    expect(await conversations.fork("saved", { kind: "latest" }, refused.ctx)).toMatchObject({ status: "failed", reason: "disk is full", mayHaveApplied: false });
  });

  it("never passes off a partial or broken read as the whole conversation", async () => {
    const reader = (pages: (params: Record<string, unknown>) => Record<string, unknown>, thread: object = { historyMode: "paginated" }): CodexRequest =>
      async (method, params) => method === "thread/read" ? { thread: { id: "saved", ...thread } } : pages(params);
    expect(await readCodexConversation(reader(() => ({ data: [{ id: "t", itemsView: "summary" }], nextCursor: null })), "saved")).toMatchObject({ complete: false });
    await expect(readCodexConversation(reader(() => ({ data: [], nextCursor: "same" })), "saved")).rejects.toThrow("repeated a page");
    await expect(readCodexConversation(reader(() => ({ data: [] })), "saved")).rejects.toThrow("invalid page");
    await expect(readCodexConversation(reader(() => ({}), { id: "another" }), "saved")).rejects.toThrow("another thread");
    await expect(readCodexConversation(reader(() => ({}), { historyMode: "new-format" }), "saved")).rejects.toMatchObject({ result: { status: "unsupported" } });
  });
});
