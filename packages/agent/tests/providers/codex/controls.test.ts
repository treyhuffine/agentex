import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { UNSUPPORTED_CONTROLS } from "../../../src/control-plane.js";
import { codexControlCapabilities } from "../../../src/providers/codex/capabilities.js";
import { codexMessageInput, type CodexControlProfile } from "../../../src/providers/codex/controls.js";
import { CodexSessionImpl } from "../../../src/providers/codex/session.js";
import type { SessionContext } from "../../../src/types.js";

type Params = Record<string, unknown>;
type Handler = (params: Params) => Params | { error: string; code?: number } | undefined;
const everything: CodexControlProfile = {
  capabilities: codexControlCapabilities, settingsUpdate: false,
  conversations: { read: true, forkLatest: true, forkTurn: true, deferGoalContinuation: true },
};

/** A session on an app-server that answers with `handlers`. A null profile is one whose protocol can't be read. */
async function harness(handlers: Record<string, Handler> = {}, { profile = everything as CodexControlProfile | null, context = {} as SessionContext, ephemeral = false } = {}) {
  const writes: { id: number; method: string; params: Params }[] = [];
  const proc = new EventEmitter() as unknown as ChildProcess;
  const stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
  const stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
  const stdin = Object.assign(new EventEmitter(), {
    write(line: string, callback?: (error?: Error) => void) {
      const request = JSON.parse(line);
      writes.push(request);
      callback?.();
      if (request.id === undefined || !request.method) return true;
      queueMicrotask(() => {
        const handler = handlers[request.method];
        const result = handler ? handler(request.params) : request.method === "initialize" ? { userAgent: "codex/0.177.3" }
          : request.method === "thread/start" ? { thread: { id: "root-thread" } } : {};
        if (result === undefined) return;
        const response = "error" in result ? { error: { code: result.code ?? -32600, message: result.error } } : { result };
        stdout.emit("data", `${JSON.stringify({ id: request.id, ...response })}\n`);
      });
      return true;
    }, end() {},
  });
  Object.assign(proc, { stdout, stderr, stdin, kill() { proc.emit("exit", 0, null); return true; } });
  const session = new CodexSessionImpl(proc, context, "/tmp", "gpt-test", null, null, undefined, ephemeral,
    async () => structuredClone(profile) ?? { ...everything, capabilities: { ...UNSUPPORTED_CONTROLS } });
  await session.handshake();
  const sent = (method: string) => writes.filter((write) => write.method === method).map((write) => write.params);
  /** Close with a turn open, and let the turn settle. */
  const end = async (...turns: { result: Promise<unknown> }[]) => { await session.close(); await Promise.all(turns.map((turn) => turn.result.catch(() => {}))); };
  /** Answer a request whose handler left it waiting. */
  const answer = (method: string, result: Params) => { stdout.emit("data", `${JSON.stringify({ id: writes.find((write) => write.method === method)!.id, result })}\n`); };
  return { session, writes, sent, proc, end, answer, feed(method: string, params: Params) { stdout.emit("data", `${JSON.stringify({ method, params })}\n`); } };
}
const started: Handler = () => ({ turn: { id: "native-turn" } });
/** A saved thread whose turns come from `turns`, one read at a time. */
const thread = (turns: () => string[], extra: object = {}): Record<string, Handler> => ({
  "thread/read": () => ({ thread: { id: "root-thread", historyMode: "paginated", ephemeral: false, ...extra } }),
  "thread/turns/list": (params) => ({ data: turns().map((id) => ({ id, itemsView: params["itemsView"], items: [] })), nextCursor: null }),
});

describe("Codex live controls", () => {
  it("can reopen only a conversation Codex saves", async () => {
    const saved = await harness();
    expect(saved.session.controls.capabilities.resume).toBe(true);
    const ephemeral = await harness({}, { ephemeral: true });
    expect(ephemeral.session.controls.capabilities.resume).toBe(false);
    await Promise.all([saved.end(), ephemeral.end()]);
  });

  it("offers nothing optional when it can't read the binary's protocol", async () => {
    const h = await harness({ "turn/start": started }, { profile: null });
    expect(await h.session.controls.terminateBackgroundProcess("42")).toMatchObject({ status: "unsupported" });
    expect(await h.session.controls.revert("turn")).toMatchObject({ status: "unsupported" });
    await expect(h.session.send({ content: [{ type: "text", text: "x" }], outputSchema: {} })).rejects.toMatchObject({ code: "unsupported_message" });
    expect(h.sent("turn/start")).toEqual([]);
    const turn = await h.session.send("ordinary chat still works");
    expect(h.sent("turn/start")).toHaveLength(1);
    await h.end(turn);
    await expect(harness({}, { profile: null, context: { config: { outputSchema: { type: "object" } } } })).rejects.toThrow("Could not confirm");
  });

  it("reverts to before a turn, then reads the conversation back", async () => {
    let turns = ["turn-1", "turn-2", "turn-3"];
    const h = await harness({ ...thread(() => turns), "thread/revert": () => { turns = ["turn-1"]; return {}; } });
    expect(await h.session.controls.revert("missing")).toMatchObject({ status: "rejected", code: "invalid_boundary" });
    expect(h.sent("thread/revert")).toEqual([]);
    expect(await h.session.controls.revert("turn-2")).toMatchObject({ status: "ok", value: { filesRestored: false, conversation: { sessionId: "root-thread", complete: true, turns: [{ id: "turn-1" }] } } });
    expect(h.sent("thread/revert")).toEqual([{ threadId: "root-thread", beforeTurnId: "turn-2" }]);
    await h.end();
  });

  it("doesn't claim a revert it can't see, or one Codex refused", async () => {
    const ignored = await harness({ ...thread(() => ["turn-1", "turn-2"]), "thread/revert": () => ({}) });
    expect(await ignored.session.controls.revert("turn-2")).toMatchObject({ status: "failed", code: "readback_failed", mayHaveApplied: true });
    const refused = await harness({ ...thread(() => ["turn-1", "turn-2"]), "thread/revert": () => ({ error: "disk is full" }) });
    expect(await refused.session.controls.revert("turn-2")).toMatchObject({ status: "failed", reason: "disk is full", mayHaveApplied: false });
    await Promise.all([ignored.end(), refused.end()]);
  });

  it.each([{ historyMode: "legacy" }, { ephemeral: true }])("won't revert a thread Codex can't: %j", async (extra) => {
    const h = await harness({ ...thread(() => ["turn-1"], extra), "thread/read": (params) => ({ thread: { id: "root-thread", historyMode: "paginated", ephemeral: false, ...extra, ...(params["includeTurns"] ? { turns: [{ id: "turn-1", items: [] }] } : {}) } }) });
    expect(await h.session.controls.revert("turn-1")).toMatchObject({ status: "unsupported" });
    expect(h.sent("thread/revert")).toEqual([]);
    await h.end();
  });

  it("steers the running turn, and refuses any other without asking Codex", async () => {
    const h = await harness({ "turn/start": started, "turn/steer": (params) => ({ turnId: params["expectedTurnId"] }) });
    const turn = await h.session.send("start");
    await vi.waitFor(() => expect(h.session.controls.activeTurnId).toBe("native-turn"));
    expect(await h.session.controls.steer("focus on tests", "previous-turn")).toMatchObject({ status: "rejected", code: "stale_turn" });
    expect(await h.session.controls.steer("focus on tests", "native-turn")).toEqual({ status: "ok", value: { turnId: "native-turn" } });
    expect(h.sent("turn/steer")).toEqual([{ threadId: "root-thread", input: [{ type: "text", text: "focus on tests", text_elements: [] }], expectedTurnId: "native-turn" }]);
    h.feed("turn/completed", { threadId: "root-thread", turn: { id: "native-turn", status: "completed" } });
    expect(h.session.controls.activeTurnId).toBeNull();
    await h.end(turn);
  });

  it.each<[Handler, object]>([
    [() => ({ turnId: "another-turn" }), { status: "failed", code: "turn_mismatch", mayHaveApplied: true }],
    [() => ({ error: "expected active turn id `native-turn` but found `another`" }), { status: "rejected", code: "stale_turn" }],
  ])("doesn't call a message steered when Codex took it elsewhere", async (steer, outcome) => {
    const h = await harness({ "turn/start": started, "turn/steer": steer });
    const turn = await h.session.send("start");
    await vi.waitFor(() => expect(h.session.controls.activeTurnId).toBe("native-turn"));
    expect(await h.session.controls.steer("steer", "native-turn")).toMatchObject(outcome);
    await h.end(turn);
  });

  it("keeps the order of text and images, and parses the schema's answer", async () => {
    const h = await harness({ "turn/start": started });
    const message = { content: [
      { type: "text" as const, text: "inspect" }, { type: "image" as const, source: { type: "base64" as const, mediaType: "image/png", data: "AA==" } },
      { type: "text" as const, text: "then" }, { type: "image" as const, source: { type: "file" as const, path: "/tmp/photo.png" } },
    ], outputSchema: { type: "object" } };
    const turn = await h.session.send(message);
    expect(codexMessageInput(message)).toEqual([
      { type: "text", text: "inspect", text_elements: [] }, { type: "image", url: "data:image/png;base64,AA==" }, { type: "text", text: "then", text_elements: [] },
      { type: "localImage", path: "/tmp/photo.png" },
    ]);
    // Codex refuses a web address, which would fail the whole turn.
    await expect(h.session.send({ content: [{ type: "image", source: { type: "url", url: "https://example.invalid/a.png" } }] })).rejects.toMatchObject({ code: "unsupported_message" });
    expect(h.sent("turn/start")[0]).toMatchObject({ input: codexMessageInput(message), outputSchema: { type: "object" } });
    h.feed("item/completed", { threadId: "root-thread", turnId: "native-turn", item: { type: "agentMessage", id: "a", text: '{"ok":true}' } });
    h.feed("turn/completed", { threadId: "root-thread", turn: { id: "native-turn", status: "completed" } });
    expect(await turn.result).toMatchObject({ status: "completed", structuredOutput: { ok: true }, conversationTurnId: "native-turn" });
    await h.end();
  });

  it("changes settings for the turns that follow", async () => {
    const h = await harness({ "turn/start": started });
    expect(await h.session.controls.reconfigure({ model: "new-model", effort: "high" })).toEqual({ status: "ok", value: { applied: { model: "new-model", effort: "high" }, mode: "next_turn" } });
    expect(h.sent("turn/start")).toEqual([]);
    const turn = await h.session.send("next");
    expect(h.sent("turn/start")[0]).toMatchObject({ model: "new-model", effort: "high" });
    await h.end(turn);
  });

  it("tells Codex at once where it can, and keeps the old settings if it's refused", async () => {
    let refuse = false;
    const h = await harness({ "thread/settings/update": () => refuse ? { error: "no such model" } : {}, "turn/start": started }, { profile: { ...everything, settingsUpdate: true } });
    expect(await h.session.controls.reconfigure({ model: "next-model", effort: "high", serviceTier: "default" })).toMatchObject({ status: "ok" });
    expect(h.sent("thread/settings/update")).toEqual([{ threadId: "root-thread", model: "next-model", effort: "high", serviceTier: "default" }]);
    refuse = true;
    expect(await h.session.controls.reconfigure({ model: "unknown" })).toMatchObject({ status: "failed", reason: "no such model", mayHaveApplied: false });
    const turn = await h.session.send("still the last good one");
    expect(h.sent("turn/start")[0]).toMatchObject({ model: "next-model" });
    expect(h.session.controls.configuration).toEqual({ model: "next-model", effort: "high", serviceTier: "default" });
    await h.end(turn);
  });

  it("checks a faster tier the way startup does", async () => {
    const models: Handler = () => ({ data: [{ model: "gpt-test", supportedServiceTiers: [] }], nextCursor: null });
    const off = await harness({ "config/read": () => ({ config: { features: { fast_mode: false } } }), "model/list": models });
    expect(await off.session.controls.reconfigure({ serviceTier: "fast" })).toMatchObject({ status: "unsupported" });
    const on = await harness({ "config/read": () => ({ config: {} }), "model/list": models });
    expect(await on.session.controls.reconfigure({ serviceTier: "fast" })).toMatchObject({ status: "rejected", code: "invalid_input" });
    expect(await on.session.controls.reconfigure({ serviceTier: "warp" as never })).toMatchObject({ status: "rejected", code: "invalid_input" });
    await Promise.all([off.end(), on.end()]);
  });

  it("switches modes with Codex's own instructions, and later changes reach them", async () => {
    const h = await harness({ "collaborationMode/list": () => ({ data: [{ name: "Plan", mode: "plan", model: "catalog-model", reasoning_effort: "medium" }] }), "turn/start": started });
    expect(await h.session.controls.reconfigure({ modeId: "missing" })).toMatchObject({ status: "rejected", code: "invalid_input" });
    expect(await h.session.controls.reconfigure({ modeId: "plan" })).toMatchObject({ status: "ok" });
    await h.session.controls.reconfigure({ model: "new-model", effort: "high" });
    const turn = await h.session.send("plan");
    expect(h.sent("turn/start")[0]).toMatchObject({ collaborationMode: { mode: "plan", settings: { model: "new-model", reasoning_effort: "high", developer_instructions: null } } });
    await h.end(turn);
  });

  it("reopens a conversation in a mode with the model the caller chose, not the saved one", async () => {
    const h = await harness({
      "thread/resume": () => ({ thread: { id: "root-thread" }, model: "saved-model" }),
      "collaborationMode/list": () => ({ data: [{ name: "Plan", mode: "plan", model: "catalog-model" }] }), "turn/start": started,
    }, { context: { sessionParams: { sessionId: "root-thread" }, config: { modeId: "plan" } } });
    const turn = await h.session.send("plan");
    expect(h.sent("turn/start")[0]).toMatchObject({ collaborationMode: { mode: "plan", settings: { model: "gpt-test" } } });
    await h.end(turn);
  });

  it("says what a restart can change, from what this version takes", async () => {
    const all = await harness();
    expect(all.session.controls.capabilities.restartConfiguration).toEqual(["model", "effort", "serviceTier", "planMode", "modeId", "outputSchema"]);
    const unknown = await harness({}, { profile: null });
    expect(unknown.session.controls.capabilities.restartConfiguration).toEqual(["model", "effort", "serviceTier", "planMode"]);
    await Promise.all([all.end(), unknown.end()]);
  });

  it("never sends a message given up while a change was running", async () => {
    const h = await harness({ "thread/settings/update": () => undefined, "turn/start": started }, { profile: { ...everything, settingsUpdate: true } });
    const change = h.session.controls.reconfigure({ model: "next-model" });
    await vi.waitFor(() => expect(h.sent("thread/settings/update")).toHaveLength(1));
    const abort = new AbortController();
    const sending = h.session.send("secret", { signal: abort.signal });
    abort.abort();
    h.answer("thread/settings/update", {});
    await change;
    expect(await (await sending).result).toMatchObject({ status: "aborted", errorMessage: expect.stringContaining("before it was sent") });
    expect(h.sent("turn/start")).toEqual([]);
    await h.end();
  });

  it("lists every page of processes and ends one by its id", async () => {
    const h = await harness({
      "thread/backgroundTerminals/list": (params) => ({ data: [{ processId: params["cursor"] ? "43" : "42", command: "server", cwd: "/tmp" }], nextCursor: params["cursor"] ? null : "next" }),
      "thread/backgroundTerminals/terminate": (params) => ({ terminated: params["processId"] === "42" }),
    });
    expect(await h.session.controls.listBackgroundProcesses()).toMatchObject({ status: "ok", value: [{ id: "42", command: "server", cwd: "/tmp" }, { id: "43" }] });
    expect(await h.session.controls.terminateBackgroundProcess("42")).toEqual({ status: "ok", value: { terminated: true } });
    expect(await h.session.controls.terminateBackgroundProcess("gone")).toEqual({ status: "ok", value: { terminated: false } });
    await h.end();
  });

  it("reports an operation this version doesn't have as unsupported", async () => {
    const h = await harness({ "thread/backgroundTerminals/list": () => ({ error: "Method not found", code: -32601 }) });
    expect(await h.session.controls.listBackgroundProcesses()).toMatchObject({ status: "unsupported" });
    await h.end();
  });

  it("holds a send until the revert is done, and settles both if Codex exits", async () => {
    let answer = false;
    const h = await harness({ ...thread(() => ["turn-1", "turn-2"]), "turn/start": started, "thread/revert": () => answer ? {} : undefined });
    const revert = h.session.controls.revert("turn-2");
    const sending = h.session.send("after the revert").then(() => "sent", () => "refused");
    await vi.waitFor(() => expect(h.sent("thread/revert")).toHaveLength(1));
    expect(h.sent("turn/start")).toEqual([]);
    h.proc.emit("exit", 1, null);
    expect(await revert).toMatchObject({ status: "failed", mayHaveApplied: true });
    expect(await sending).toBe("refused");
  });
});
