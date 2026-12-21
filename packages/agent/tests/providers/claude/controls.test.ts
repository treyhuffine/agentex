import { describe, it, expect, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeSessionImpl } from "../../../src/providers/claude/session.js";
import { runClaudeHistoryWorker, type ClaudeHistorySdk } from "../../../src/providers/claude/history-worker.js";
import type { SessionContext, StreamEvent } from "../../../src/types.js";

const sdkUrl = new URL("../../fixtures/mock-claude-history-sdk.mjs", import.meta.url).href;
const temporary: string[] = [];
afterEach(async () => { vi.useRealTimers(); await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

function makeSession(ctx: SessionContext = {}, sdk: ClaudeHistorySdk | null = null) {
  const writes: Record<string, unknown>[] = [];
  const proc = new EventEmitter() as unknown as ChildProcess;
  const stdin = Object.assign(new EventEmitter(), { write: (chunk: string) => { writes.push(JSON.parse(chunk)); return true; }, end: () => {} });
  const stdout = Object.assign(new EventEmitter(), { setEncoding: () => {} });
  const stderr = Object.assign(new EventEmitter(), { setEncoding: () => {} });
  Object.assign(proc, { stdin, stdout, stderr, kill: () => { queueMicrotask(() => proc.emit("exit", 0)); return true; } });
  const session = new ClaudeSessionImpl(proc, ctx, null, null, null, sdk);
  const feed = (message: Record<string, unknown>) => stdout.emit("data", JSON.stringify(message) + "\n");
  feed({ type: "system", subtype: "init", session_id: "original" });
  const reply = (error?: string, value: Record<string, unknown> = {}) => {
    const request = writes.at(-1)!;
    feed({ type: "control_response", response: { request_id: request.request_id, subtype: error ? "error" : "success", ...(error ? { error } : { response: value }) } });
  };
  return { session, proc, writes, feed, reply };
}

async function historyContext() {
  const home = await mkdtemp(join(tmpdir(), "agentex-claude-controls-"));
  temporary.push(home);
  const messages = [{ uuid: "m1", type: "user", message: { content: [{ type: "text", text: "one" }] } }, { uuid: "m2", type: "assistant", message: { content: [{ type: "text", text: "two" }] } }];
  await writeFile(join(home, "original.json"), JSON.stringify(messages));
  return { home, messages, ctx: { cwd: home, env: { CLAUDE_CONFIG_DIR: home } } as SessionContext };
}

describe("Claude native controls", () => {
  it("reports absent optional SDK and unsupported revert/steering truthfully", async () => {
    const { session, writes } = makeSession();
    expect(session.controls.capabilities.fork).toEqual([]);
    expect(session.controls.capabilities.snapshot).toBe(false);
    expect((await session.controls.fork({ kind: "message", id: "m1" })).status).toBe("unsupported");
    expect((await session.controls.revert({ kind: "before_message", id: "m1" })).status).toBe("unsupported");
    expect((await session.controls.steer({ content: [{ type: "text", text: "steer" }] }, "turn")).status).toBe("unsupported");
    expect(writes).toHaveLength(0);
    await session.close();
  });

  it("preserves structured native image content and existing string input", async () => {
    const { session, writes, feed } = makeSession();
    const sent = await session.controls.sendMessage({ content: [{ type: "text", text: "Look" }, { type: "image", source: { type: "base64", data: "aGVsbG8=", mediaType: "image/png" } }] });
    expect(sent.status).toBe("ok");
    expect(writes[0]).toMatchObject({ message: { content: [{ type: "text", text: "Look" }, { type: "image", source: { type: "base64", data: "aGVsbG8=", media_type: "image/png" } }] } });
    feed({ type: "result", subtype: "success", result: "done" });
    if (sent.status === "ok") await sent.value.result;
    const stringSent = await session.send("Still a string");
    expect(writes.at(-1)).toMatchObject({ message: { content: "Still a string" } });
    feed({ type: "result", subtype: "success", result: "done" });
    await stringSent.result;
    await session.close();
  });

  it("retires result-only fallback sends before a later init opens the next turn", async () => {
    const { session, feed } = makeSession();
    const first = await session.send("first");
    feed({ type: "result", subtype: "success", session_id: "original", result: "one" });
    await first.result;
    const second = await session.send("second");
    feed({ type: "system", subtype: "init", session_id: "original" });
    feed({ type: "result", subtype: "success", session_id: "original", result: "two" });
    expect((await second.result).summary).toBe("two");
    await session.close();
  });

  it("ignores a duplicate terminal UUID even after the next turn starts", async () => {
    const events: StreamEvent[] = [];
    const { session, feed } = makeSession({ onEvent: event => { events.push(event); } });
    const first = await session.send("first");
    feed({ type: "command_lifecycle", state: "started", command_uuid: first.uuid });
    feed({ type: "result", uuid: "result-one", subtype: "success", result: "one" });
    await first.result;
    const second = await session.send("second");
    feed({ type: "command_lifecycle", state: "started", command_uuid: second.uuid });
    feed({ type: "result", uuid: "result-one", subtype: "success", result: "one" });
    let settled = false;
    void second.result.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    feed({ type: "result", uuid: "result-two", subtype: "success", result: "two" });
    expect((await second.result).summary).toBe("two");
    expect(events.filter(event => event.type === "result")).toHaveLength(2);
    await session.close();
  });

  it("normalizes an explicit native interruption marker without guessing from local intent", async () => {
    const { session, feed } = makeSession();
    const sent = await session.send("interrupt");
    await session.interrupt();
    feed({ type: "result", subtype: "success", result: "partial", stop_reason: "interrupt" });
    expect(await sent.result).toMatchObject({ status: "aborted", errorCode: "aborted" });
    const completed = await session.send("finished before interrupt");
    await session.interrupt();
    feed({ type: "result", subtype: "success", result: "done", stop_reason: "end_turn" });
    expect((await completed.result).status).toBe("completed");
    await session.close();
  });

  it("retains configured structured output and refuses schema changes before sending", async () => {
    const schema = { type: "object", properties: { ok: { type: "boolean" } } };
    const { session, writes, feed } = makeSession({ config: { outputSchema: schema } });
    expect(session.controls.capabilities.structuredOutput).toBe(true);
    expect((await session.controls.sendMessage({ content: [{ type: "text", text: "answer" }], outputSchema: { type: "string" } })).status).toBe("unsupported");
    expect(writes).toHaveLength(0);
    const sent = await session.controls.sendMessage({ content: [{ type: "text", text: "answer" }], outputSchema: schema });
    feed({ type: "result", subtype: "success", result: "done", structured_output: { ok: true } });
    if (sent.status !== "ok") throw new Error("Expected send");
    expect(await sent.value.result).toMatchObject({ structuredOutput: { ok: true } });
    await session.close();
  });

  it("applies model and effort together through native flag settings without inference", async () => {
    const { session, writes, reply } = makeSession();
    const applied = session.controls.reconfigure({ model: "sonnet", effort: "high" });
    expect(writes[0]).toMatchObject({ type: "control_request", request: { subtype: "apply_flag_settings", settings: { model: "sonnet", effortLevel: "high" } } });
    reply();
    expect(await applied).toEqual({ status: "ok", value: { applied: { model: "sonnet", effort: "high" }, mode: "next_turn" } });
    expect((await session.controls.reconfigure({ thinking: "high" })).status).toBe("unsupported");
    await session.close();
  });

  it("returns typed unsupported when an older runtime lacks a native control", async () => {
    const { session, reply } = makeSession();
    const applied = session.controls.reconfigure({ model: "sonnet" });
    reply("Unknown request subtype: set_model");
    expect((await applied).status).toBe("unsupported");
    expect(session.controls.capabilities.liveConfiguration).not.toContain("model");
    await session.close();
  });

  it("reports a native task-stop acknowledgement without inventing terminal status", async () => {
    const events: StreamEvent[] = [];
    const { session, writes, reply } = makeSession({ onEvent: event => { events.push(event); } });
    const stopped = session.controls.stopTask("task-1");
    expect(writes.at(-1)).toMatchObject({ request: { subtype: "stop_task", task_id: "task-1" } });
    reply();
    expect(await stopped).toEqual({ status: "ok", value: { accepted: true } });
    expect(events.filter(event => event.type === "background_task")).toHaveLength(0);
    await session.close();
  });

  it("settles a control when transport exits and bounds hung native requests", async () => {
    const { session, proc } = makeSession();
    const applied = session.controls.reconfigure({ model: "sonnet" });
    proc.emit("exit", 1, null);
    expect((await applied).status).toBe("failed");
    const hung = makeSession();
    vi.useFakeTimers();
    const request = hung.session.controls.reconfigure({ model: "sonnet" });
    await vi.advanceTimersByTimeAsync(10_001);
    expect(await request).toMatchObject({ status: "failed", mayHaveApplied: true });
    await hung.session.close();
  });

  it("forks through an explicit message with native SDK and leaves source identity/history intact", async () => {
    const { ctx, home, messages } = await historyContext();
    const { session } = makeSession(ctx, { moduleUrl: sdkUrl, fork: true, snapshot: true });
    expect(await session.controls.fork({ kind: "message", id: "m1" })).toEqual({ status: "ok", value: { sessionId: "original-fork" } });
    expect(session.sessionId).toBe("original");
    expect(JSON.parse(await readFile(join(home, "original.json"), "utf8"))).toEqual(messages);
    expect(JSON.parse(await readFile(join(home, "original-fork.json"), "utf8"))).toEqual(messages.slice(0, 1));
    expect(await session.controls.fork({ kind: "message", id: "missing" })).toMatchObject({ status: "rejected", code: "invalid_boundary" });
    const snapshot = await session.controls.snapshot();
    expect(snapshot).toMatchObject({ status: "ok", value: { sessionId: "original", complete: true, entries: [{ id: "m1", kind: "message" }, { id: "m2", kind: "message" }] } });
    await session.close();
  });

  it("scopes native SDK history reads to the supplied home and symlink cwd", async () => {
    const { ctx, home } = await historyContext();
    const link = home + "-link";
    temporary.push(link);
    await symlink(home, link);
    await runClaudeHistoryWorker({ ...ctx, cwd: link }, sdkUrl, "getSessionMessages", "original", { dir: link });
    const call = JSON.parse((await readFile(join(home, "calls.jsonl"), "utf8")).trim());
    expect(call).toMatchObject({ home, cwd: await realpath(home), options: { dir: link } });
  });

  it("does not claim authoritative empty history when the native API returns no messages", async () => {
    const { ctx, home } = await historyContext();
    await writeFile(join(home, "original.json"), "[]");
    const { session } = makeSession(ctx, { moduleUrl: sdkUrl, fork: true, snapshot: true });
    expect(await session.controls.snapshot()).toMatchObject({ status: "failed", code: "history_unavailable", mayHaveApplied: false });
    await session.close();
  });

  it("prevents sends racing a history operation and cancels the worker on session close", async () => {
    const { ctx } = await historyContext();
    const { session } = makeSession({ ...ctx, env: { ...ctx.env, AGENTEX_TEST_HISTORY_HANG: "1" } }, { moduleUrl: sdkUrl, fork: true, snapshot: true });
    const snapshot = session.controls.snapshot();
    await expect(session.send("race")).rejects.toThrow("Native conversation operation");
    await session.close();
    expect(await snapshot).toMatchObject({ status: "failed" });
  });

  it("kills a hung SDK worker and reports a crash without inventing history", async () => {
    const { ctx } = await historyContext();
    await expect(runClaudeHistoryWorker({ ...ctx, env: { ...ctx.env, AGENTEX_TEST_HISTORY_HANG: "1" } }, sdkUrl, "getSessionMessages", "original", {}, 100)).rejects.toThrow("timed out");
    await expect(runClaudeHistoryWorker({ ...ctx, env: { ...ctx.env, AGENTEX_TEST_HISTORY_CRASH: "1" } }, sdkUrl, "getSessionMessages", "original")).rejects.toThrow("invalid response");
  });
});
