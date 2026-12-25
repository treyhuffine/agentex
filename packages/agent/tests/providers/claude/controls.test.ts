import { describe, it, expect, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConversations } from "../../../src/conversations.js";
import { claudeConversationCapabilities } from "../../../src/providers/claude/capabilities.js";
import { claudeConversation, claudeConversationsWith, runClaudeHistory } from "../../../src/providers/claude/conversations.js";
import { ClaudeSessionImpl } from "../../../src/providers/claude/session.js";
import type { SessionContext, StreamEvent } from "../../../src/types.js";

const sdkUrl = new URL("../../fixtures/mock-claude-history-sdk.mjs", import.meta.url).href;
const temporary: string[] = [];
afterEach(async () => { vi.useRealTimers(); await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

function makeSession(ctx: SessionContext = {}) {
  const writes: Record<string, unknown>[] = [];
  const proc = new EventEmitter() as unknown as ChildProcess;
  const stdin = Object.assign(new EventEmitter(), { write: (chunk: string) => { writes.push(JSON.parse(chunk)); return true; }, end: () => {} });
  const stdout = Object.assign(new EventEmitter(), { setEncoding: () => {} });
  const stderr = Object.assign(new EventEmitter(), { setEncoding: () => {} });
  Object.assign(proc, { stdin, stdout, stderr, kill: () => { queueMicrotask(() => proc.emit("exit", 0)); return true; } });
  const session = new ClaudeSessionImpl(proc, ctx, null);
  const feed = (message: Record<string, unknown>) => stdout.emit("data", JSON.stringify(message) + "\n");
  feed({ type: "system", subtype: "init", session_id: "original" });
  const reply = (error?: string, value: Record<string, unknown> = {}) => {
    const request = writes.at(-1)!;
    feed({ type: "control_response", response: { request_id: request.request_id, subtype: error ? "error" : "success", ...(error ? { error } : { response: value }) } });
  };
  const requests = () => writes.flatMap((write) => write.type === "control_request" ? [write.request] : []);
  return { session, proc, writes, requests, feed, reply };
}
const done = { type: "result", subtype: "success", result: "done", stop_reason: "end_turn" };

describe("Claude messages sent while a turn runs", () => {
  // The order real Claude Code writes these in.
  const command = (state: string, sent: { uuid: string }) => ({ type: "command_lifecycle", state, command_uuid: sent.uuid });
  const answer = (result: string) => ({ ...done, result });
  const settled = async (sent: { result: Promise<unknown> }) => Promise.race([sent.result.then(() => true), new Promise((resolve) => setTimeout(resolve, 20, false))]);

  it("gives a message that waited its own answer, and stays busy until then", async () => {
    const { session, feed } = makeSession();
    const first = await session.send("first");
    feed(command("started", first));
    const second = await session.send("second");
    feed(command("queued", second));
    feed(answer("ONE"));
    expect(await first.result).toMatchObject({ summary: "ONE", conversationTurnId: first.uuid });
    expect(session.state).toBe("thinking");
    expect(await session.controls.reconfigure({ model: "sonnet" })).toMatchObject({ status: "rejected", code: "busy" });
    expect(await settled(second)).toBe(false);
    feed(command("started", second));
    feed(answer("TWO"));
    expect(await second.result).toMatchObject({ summary: "TWO", conversationTurnId: second.uuid });
    expect(session.state).toBe("idle");
    await session.close();
  });

  it("answers a message taken into the running turn with that turn's answer", async () => {
    const { session, feed } = makeSession();
    const first = await session.send("first");
    feed(command("started", first));
    const second = await session.send("second");
    // Claude is done with the message before the turn it joined has an answer.
    for (const state of ["queued", "started", "completed"]) feed(command(state, second));
    expect(await settled(second)).toBe(false);
    feed(answer("BOTH"));
    // Claude saves the turn under the last message it took.
    for (const sent of [first, second]) expect(await sent.result).toMatchObject({ status: "completed", summary: "BOTH", conversationTurnId: second.uuid });
    expect(session.state).toBe("idle");
    await session.close();
  });

  it("cancels only the waiting message when it's given up", async () => {
    const { session, feed, requests, reply } = makeSession();
    const first = await session.send("first");
    feed(command("started", first));
    const abort = new AbortController();
    const second = await session.send("second", { signal: abort.signal });
    feed(command("queued", second));
    abort.abort();
    expect(await second.result).toMatchObject({ status: "aborted", errorCode: "aborted" });
    reply(undefined, { cancelled: true });
    feed(command("cancelled", second));
    feed(answer("ONE"));
    expect(await first.result).toMatchObject({ status: "completed", summary: "ONE" });
    expect(requests()).toEqual([{ subtype: "cancel_async_message", message_uuid: second.uuid }]);
    expect(session.state).toBe("idle");
    await session.close();
  });

  it("never sends a message given up while a change was running", async () => {
    const { session, writes, reply } = makeSession();
    const change = session.controls.reconfigure({ model: "sonnet" });
    const abort = new AbortController();
    const sending = session.send("secret", { signal: abort.signal });
    abort.abort();
    reply();
    await change;
    expect(await (await sending).result).toMatchObject({ status: "aborted", errorMessage: expect.stringContaining("before it was sent") });
    expect(writes.some((write) => write.type === "user")).toBe(false);
    expect(session.state).toBe("idle");
    await session.close();
  });
});

describe("Claude live controls", () => {
  it("knows the conversation it resumed before Claude says so", async () => {
    const proc = Object.assign(new EventEmitter(), { stdin: Object.assign(new EventEmitter(), { write: () => true, end: () => {} }), stdout: Object.assign(new EventEmitter(), { setEncoding() {} }), stderr: Object.assign(new EventEmitter(), { setEncoding() {} }), kill: () => true });
    const open = (config = {}) => new ClaudeSessionImpl(proc as unknown as ChildProcess, { sessionParams: { sessionId: "saved" }, config }, null).sessionId;
    expect(open()).toBe("saved");
    // Forking on resume gives the conversation a new id, which only Claude knows.
    expect(open({ extraArgs: ["--fork-session"] })).toBeNull();
  });

  it("sends images in Claude's own shape, and a string as a string", async () => {
    const { session, writes, feed } = makeSession();
    const sent = await session.send({ content: [
      { type: "text", text: "Look" }, { type: "image", source: { type: "base64", data: "aGVsbG8=", mediaType: "image/png" } }, { type: "image", source: { type: "url", url: "https://example.invalid/a.png" } },
    ] });
    expect(writes[0]).toMatchObject({ uuid: sent.uuid, message: { content: [
      { type: "text", text: "Look" }, { type: "image", source: { type: "base64", data: "aGVsbG8=", media_type: "image/png" } }, { type: "image", source: { type: "url", url: "https://example.invalid/a.png" } },
    ] } });
    feed(done);
    await sent.result;
    const plain = await session.send("Still a string");
    expect(writes.at(-1)).toMatchObject({ message: { content: "Still a string" } });
    feed(done);
    await plain.result;
    await session.close();
  });

  it("returns the schema's answer, and fixes the schema at startup", async () => {
    const { session, writes, feed } = makeSession({ config: { outputSchema: { type: "object" } } });
    expect(session.controls.capabilities.structuredOutput).toBe("session");
    await expect(session.send({ content: [{ type: "text", text: "answer" }], outputSchema: { type: "string" } })).rejects.toMatchObject({ code: "unsupported_message" });
    expect(writes).toHaveLength(0);
    const sent = await session.send("answer");
    feed({ ...done, structured_output: { ok: true } });
    expect((await sent.result).structuredOutput).toEqual({ ok: true });
    await session.close();
  });

  it.each(["aborted_streaming", "aborted_tools"])("reports a turn Claude says was interrupted: %s", async (terminal_reason) => {
    const { session, feed } = makeSession();
    const sent = await session.send("interrupt");
    await session.interrupt();
    feed({ type: "result", subtype: "error_during_execution", is_error: true, stop_reason: null, terminal_reason });
    expect(await sent.result).toMatchObject({ status: "aborted", errorCode: "aborted" });
    // One that finished first is still finished.
    const finished = await session.send("finished before the interrupt");
    await session.interrupt();
    feed(done);
    expect((await finished.result).status).toBe("completed");
    await session.close();
  });

  it("changes model and effort together, and turns ultra off for a lower level", async () => {
    const { session, requests, reply } = makeSession();
    const change = async (changes: Parameters<typeof session.controls.reconfigure>[0]) => { const result = session.controls.reconfigure(changes); reply(); return result; };
    expect(await change({ model: "sonnet", effort: "ultra" })).toEqual({ status: "ok", value: { applied: { model: "sonnet", effort: "ultra" }, mode: "next_turn" } });
    expect(await change({ effort: "high" })).toMatchObject({ status: "ok" });
    expect(await change({ model: "opus" })).toMatchObject({ status: "ok", value: { mode: "live" } });
    expect(requests()).toEqual([
      { subtype: "apply_flag_settings", settings: { model: "sonnet", effortLevel: "xhigh", ultracode: true } },
      { subtype: "apply_flag_settings", settings: { effortLevel: "high", ultracode: false } },
      { subtype: "set_model", model: "opus" },
    ]);
    // Claude would accept this one and ignore it.
    expect(await session.controls.reconfigure({ effort: "enormous" })).toMatchObject({ status: "rejected", code: "invalid_input" });
    expect(await session.controls.reconfigure({ thinking: "high" })).toMatchObject({ status: "unsupported" });
    expect(requests()).toHaveLength(3);
    await session.close();
  });

  it.each([true, false])("keeps Ultracode as the session was started when the effort changes: %s", async (ultracode) => {
    const { session, requests, reply } = makeSession({ config: { ultracode } });
    for (const effort of ["low", "max", "ultra", "ultracode"]) { const changed = session.controls.reconfigure({ effort }); reply(); expect(await changed).toMatchObject({ status: "ok" }); }
    expect(requests()).toEqual(["low", "max", "xhigh", "xhigh"].map(effortLevel => ({ subtype: "apply_flag_settings", settings: { effortLevel, ultracode } })));
    await session.close();
  });

  it("tells a refusal from a version that can't, and stops offering the second", async () => {
    const { session, reply } = makeSession();
    const refused = session.controls.reconfigure({ model: "sonnet" });
    reply("Network error: model not changed");
    expect(await refused).toEqual({ status: "failed", code: "native_error", reason: "Network error: model not changed", mayHaveApplied: false });
    const old = session.controls.reconfigure({ model: "sonnet" });
    reply("Unsupported control request subtype: set_model");
    expect(await old).toMatchObject({ status: "unsupported" });
    expect(session.controls.capabilities.liveConfiguration).toEqual(["effort"]);
    await session.close();
  });

  it("asks for a task to stop without claiming it has", async () => {
    const events: StreamEvent[] = [];
    const { session, requests, reply } = makeSession({ onEvent: event => { events.push(event); } });
    const stopped = session.controls.stopTask("task-1");
    expect(requests().at(-1)).toEqual({ subtype: "stop_task", task_id: "task-1" });
    reply();
    expect(await stopped).toEqual({ status: "ok", value: { accepted: true } });
    expect(events.filter(event => event.type === "background_task")).toHaveLength(0);
    const unknown = session.controls.stopTask("task-2");
    reply("No task found with ID task-2");
    expect(await unknown).toEqual({ status: "ok", value: { accepted: false } });
    const old = session.stopTask("task-1");
    reply("Unknown request subtype: stop_task");
    expect(await old).toEqual({ stopped: false });
    expect(session.controls.capabilities.stopTask).toBe(false);
    await session.close();
  });

  it("holds a send until a change is in, and settles the change if Claude exits", async () => {
    const { session, proc, writes, feed, reply } = makeSession();
    const change = session.controls.reconfigure({ model: "sonnet" });
    const sending = session.send("next");
    await Promise.resolve();
    expect(writes).toHaveLength(1);
    reply();
    expect(await change).toMatchObject({ status: "ok" });
    const { result } = await sending;
    expect(writes.at(-1)).toMatchObject({ type: "user", message: { content: "next" } });
    feed(done);
    await result;
    const lost = session.controls.reconfigure({ model: "opus" });
    proc.emit("exit", 1, null);
    expect(await lost).toMatchObject({ status: "failed", mayHaveApplied: true });
  });

  it("gives up on a change Claude never answers", async () => {
    const { session } = makeSession();
    vi.useFakeTimers();
    const change = session.controls.reconfigure({ model: "sonnet" });
    await vi.advanceTimersByTimeAsync(10_001);
    expect(await change).toMatchObject({ status: "failed", mayHaveApplied: true });
    await session.close();
  });

  it("settles each turn once when Claude repeats a result", async () => {
    const events: StreamEvent[] = [];
    const { session, feed } = makeSession({ onEvent: event => { events.push(event); } });
    const first = await session.send("first");
    feed({ type: "command_lifecycle", state: "started", command_uuid: first.uuid });
    feed({ ...done, uuid: "result-one", result: "one" });
    await first.result;
    const second = await session.send("second");
    feed({ type: "command_lifecycle", state: "started", command_uuid: second.uuid });
    feed({ ...done, uuid: "result-one", result: "one" });
    let settled = false;
    void second.result.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    feed({ ...done, uuid: "result-two", result: "two" });
    expect((await second.result).summary).toBe("two");
    expect(events.filter(event => event.type === "result")).toHaveLength(2);
    await session.close();
  });

  it("matches results to sends for a version that names neither", async () => {
    const { session, feed } = makeSession();
    const first = await session.send("first");
    feed({ ...done, result: "one" });
    await first.result;
    const second = await session.send("second");
    feed({ type: "system", subtype: "init", session_id: "original" });
    feed({ ...done, result: "two" });
    expect((await second.result).summary).toBe("two");
    await session.close();
  });
});

const user = (uuid: string, content: unknown, extra = {}) => ({ type: "user", uuid, message: { role: "user", content }, ...extra });
const assistant = (uuid: string) => ({ type: "assistant", uuid, message: { role: "assistant", content: [{ type: "text", text: "answer" }] } });
const toolResult = (uuid: string) => user(uuid, [{ type: "tool_result", tool_use_id: "t", content: "ok" }]);

describe("Claude conversations", () => {
  it("starts a turn at what the person sent, and keeps everything else inside it", () => {
    const native = [
      user("u1", "first"), assistant("a1"), toolResult("r1"), assistant("a2"),
      user("u2", [{ type: "text", text: "<system-reminder>context</system-reminder>look" }, { type: "image", source: {} }]), assistant("a3"),
      user("i1", "[Request interrupted by user]"),
      user("n1", "<task-notification>done</task-notification>"),
      user("m1", "extra", { isMeta: true }),
      user("u3", "<command-message>review</command-message><command-name>/review</command-name><command-args>12</command-args>"), assistant("a4"),
      user("c1", "<command-name>/compact</command-name>"), user("c2", "<local-command-stdout>ok</local-command-stdout>"),
      user("u4", [{ type: "image", source: {} }]), assistant("a5"),
    ];
    expect(claudeConversation("one", native)).toEqual({ sessionId: "one", complete: true, native, turns: [
      { id: "u1", prompt: "first", messageIds: ["u1", "a1", "r1", "a2"] },
      { id: "u2", prompt: "look", messageIds: ["u2", "a3", "i1", "n1", "m1"] },
      { id: "u3", prompt: "/review 12", messageIds: ["u3", "a4", "c1", "c2"] },
      { id: "u4", prompt: null, messageIds: ["u4", "a5"] },
    ] });
  });

  it("says when compacting has hidden earlier turns", () => {
    const summary = user("s1", "This session is being continued from a previous conversation that ran out of context.");
    expect(claudeConversation("one", [summary, assistant("a0"), user("u1", "next"), assistant("a1")])).toMatchObject({ complete: false, turns: [{ id: "u1", messageIds: ["u1", "a1"] }] });
  });

  async function saved(messages: object[]) {
    const home = await mkdtemp(join(tmpdir(), "agentex-claude-controls-"));
    temporary.push(home);
    await writeFile(join(home, "original.json"), JSON.stringify(messages));
    const ctx = { cwd: home, env: { CLAUDE_CONFIG_DIR: home } };
    return { home, ctx, stored: async (id: string) => (JSON.parse(await readFile(join(home, `${id}.json`), "utf8")) as { uuid: string }[]).map((message) => message.uuid) };
  }
  const conversations = createConversations(claudeConversationCapabilities, async () => claudeConversationsWith(() => sdkUrl));

  it("forks before or after a turn, and leaves the original alone", async () => {
    const { ctx, stored } = await saved([user("u1", "one"), assistant("a1"), user("u2", "two"), assistant("a2"), { type: "system", uuid: "s1" }]);
    const fork = (point: Parameters<typeof conversations.fork>[1]) => conversations.fork("original", point, ctx);
    const copied = async (point: Parameters<typeof conversations.fork>[1]) => { expect(await fork(point)).toEqual({ status: "ok", value: { sessionId: "original-fork" } }); return stored("original-fork"); };
    expect(await copied({ kind: "after_turn", turnId: "u1" })).toEqual(["u1", "a1"]);
    expect(await copied({ kind: "before_turn", turnId: "u2" })).toEqual(["u1", "a1"]);
    // Claude can't stop at its own system record.
    expect(await copied({ kind: "after_turn", turnId: "u2" })).toEqual(["u1", "a1", "u2", "a2"]);
    expect(await copied({ kind: "latest" })).toEqual(["u1", "a1", "u2", "a2", "s1"]);
    expect(await stored("original")).toEqual(["u1", "a1", "u2", "a2", "s1"]);
    expect(await fork({ kind: "before_turn", turnId: "u1" })).toMatchObject({ status: "rejected", code: "invalid_boundary" });
    expect(await fork({ kind: "after_turn", turnId: "a1" })).toMatchObject({ status: "rejected", code: "invalid_boundary" });
  });

  it("doesn't mistake a conversation it can't find for an empty one", async () => {
    const { ctx } = await saved([]);
    expect(await conversations.read("original", ctx)).toMatchObject({ status: "rejected", code: "not_found" });
  });

  it("runs the SDK with this conversation's own settings and folder", async () => {
    const { ctx, home } = await saved([user("u1", "one")]);
    const link = `${home}-link`;
    temporary.push(link);
    await symlink(home, link);
    await conversations.read("original", { ...ctx, cwd: link });
    const call = JSON.parse((await readFile(join(home, "calls.jsonl"), "utf8")).trim());
    expect(call).toMatchObject({ home, cwd: await realpath(home), options: { dir: link } });
  });

  it("stops a reader that hangs, crashes or is no longer wanted", async () => {
    const { ctx } = await saved([user("u1", "one")]);
    const hanging = { ...ctx, env: { ...ctx.env, AGENTEX_TEST_HISTORY_HANG: "1" } };
    await expect(runClaudeHistory(hanging, sdkUrl, "getSessionMessages", "original", {}, 100)).rejects.toThrow("timed out");
    const abort = new AbortController();
    const reading = conversations.read("original", { ...hanging, signal: abort.signal });
    setTimeout(() => abort.abort(), 20);
    expect(await reading).toMatchObject({ status: "failed", reason: "Aborted", mayHaveApplied: false });
    await expect(runClaudeHistory({ ...ctx, env: { ...ctx.env, AGENTEX_TEST_HISTORY_CRASH: "1" } }, sdkUrl, "getSessionMessages", "original", {})).rejects.toThrow("stopped before it answered");
  });
});
