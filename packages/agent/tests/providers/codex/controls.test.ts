import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { CodexSessionImpl } from "../../../src/providers/codex/session.js";
import { codexControlCapabilities } from "../../../src/providers/codex/control-capability.js";
import { codexMessageInput } from "../../../src/providers/codex/controls.js";
import type { ControlCapabilities } from "../../../src/control-plane.js";
import type { SessionContext } from "../../../src/types.js";

type Params = Record<string, unknown>;
type Handler = (params: Params) => Params | { error: string } | undefined;
async function harness(handlers: Record<string, Handler> = {}, profile: ControlCapabilities | null = codexControlCapabilities, settingsUpdate = false, ephemeral = false, context: SessionContext = {}, deferGoalContinuation = false) {
  const writes: { id: number; method: string; params: Params }[] = [];
  const proc = new EventEmitter() as unknown as ChildProcess;
  const stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
  const stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
  const stdin = Object.assign(new EventEmitter(), {
    write(line: string, callback?: (error?: Error) => void) {
      const request = JSON.parse(line);
      writes.push(request);
      if (request.id === undefined || !request.method) { callback?.(); return true; }
      queueMicrotask(() => {
        const handler = handlers[request.method];
        const result = handler ? handler(request.params) : request.method === "initialize" ? { userAgent: "codex/0.177.3" }
          : request.method === "thread/start" ? { thread: { id: "root-thread" } } : {};
        if (result === undefined) return;
        const response = "error" in result ? { error: { code: -32601, message: result.error } } : { result };
        stdout.emit("data", `${JSON.stringify({ id: request.id, ...response })}\n`);
      });
      callback?.(); return true;
    }, end() {},
  });
  Object.assign(proc, { stdout, stderr, stdin, kill() { proc.emit("exit", 0, null); return true; } });
  const session = new CodexSessionImpl(proc, context, "/tmp", "gpt-test", null, null, undefined, ephemeral,
    profile ? async () => ({ capabilities: { ...profile }, settingsUpdate, deferGoalContinuation }) : undefined);
  await session.handshake();
  return { session, writes, proc, feed(method: string, params: Params) { stdout.emit("data", `${JSON.stringify({ method, params })}\n`); } };
}
const metadata = (historyMode = "paginated", ephemeral = false) => ({ thread: { id: "root-thread", historyMode, ephemeral } });

describe("Codex native controls", () => {
  it("advertises existing resume only for persistent sessions", async () => {
    const persistent = await harness();
    expect(persistent.session.controls.capabilities.resume).toBe(true);
    await persistent.session.close();
    const ephemeral = await harness({}, codexControlCapabilities, false, true);
    expect(ephemeral.session.controls.capabilities.resume).toBe(false);
    await ephemeral.session.close();
  });

  it("forks through an explicit turn while preserving the original identity", async () => {
    const h = await harness({ "thread/fork": () => ({ thread: { id: "fork-thread" } }) });
    const result = await h.session.controls.fork({ kind: "turn", id: "kept-turn" });
    expect(result).toEqual({ status: "ok", value: { sessionId: "fork-thread" } });
    expect(h.writes.find(r => r.method === "thread/fork")?.params).toEqual({ threadId: "root-thread", excludeTurns: true, lastTurnId: "kept-turn" });
    h.feed("thread/started", { thread: { id: "fork-thread", forkedFromId: "root-thread" } });
    expect(h.session.sessionId).toBe("root-thread");
    await h.session.close();
  });

  it("defers native goal continuation on a fork without starting inference", async () => {
    const h = await harness({ "thread/fork": () => ({ thread: { id: "fork-thread" } }) }, codexControlCapabilities, false, false, {}, true);
    const goals = (h.session as unknown as { _goals: { getGoal(): unknown } })._goals;
    vi.spyOn(goals, "getGoal").mockReturnValue({ status: "active" });
    expect(await h.session.controls.fork({ kind: "latest" })).toMatchObject({ status: "ok" });
    expect(h.writes.find(request => request.method === "thread/fork")?.params).toMatchObject({ deferGoalContinuation: true });
    expect(h.writes.some(request => request.method === "turn/start")).toBe(false);
    await h.session.close();
  });

  it("refuses to fork a known active goal when native continuation cannot be deferred", async () => {
    const h = await harness();
    const goals = (h.session as unknown as { _goals: { getGoal(): unknown } })._goals;
    vi.spyOn(goals, "getGoal").mockReturnValue({ status: "active" });
    expect(await h.session.controls.fork({ kind: "latest" })).toMatchObject({ status: "unsupported" });
    expect(h.writes.some(request => request.method === "thread/fork" || request.method === "turn/start")).toBe(false);
    await h.session.close();
  });

  it("reads every native page with full content and reports complete only at the end", async () => {
    const h = await harness({ "thread/read": () => metadata(), "thread/turns/list": p => ({
      data: [{ id: p.cursor ? "turn-2" : "turn-1", itemsView: "full", items: [{ type: "userMessage", content: [{ type: "image", url: "https://example.test/image.png" }] }] }],
      nextCursor: p.cursor ? null : "next",
    }) });
    const result = await h.session.controls.snapshot();
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.value.entries.map(entry => entry.id)).toEqual(["turn-1", "turn-2"]);
      expect(result.value.complete).toBe(true);
      expect(result.value.entries[0]?.native).toMatchObject({ items: [{ content: [{ type: "image" }] }] });
    }
    await h.session.close();
  });

  it("does not label summary-only native history complete", async () => {
    const h = await harness({ "thread/read": () => metadata(), "thread/turns/list": () => ({ data: [{ id: "turn-1", itemsView: "summary" }], nextCursor: null }) });
    expect(await h.session.controls.snapshot()).toMatchObject({ status: "ok", value: { complete: false } });
    await h.session.close();
  });

  it("reverts strictly before a turn and returns fresh authoritative native readback", async () => {
    let reverted = false;
    const h = await harness({ "thread/read": () => metadata(),
      "thread/revert": p => { expect(p.beforeTurnId).toBe("remove-turn"); reverted = true; return { thread: { id: "root-thread", turns: [] } }; },
      "thread/turns/list": () => ({ data: reverted ? [{ id: "retained", itemsView: "full" }] : [], nextCursor: null }),
    });
    expect(await h.session.controls.revert({ kind: "before_turn", id: "remove-turn" })).toMatchObject({ status: "ok", value: { filesRestored: false, snapshot: { entries: [{ id: "retained" }], complete: true } } });
    expect(h.writes.some(r => r.method === "thread/rollback")).toBe(false);
    await h.session.close();
  });

  it.each([["legacy", false], ["paginated", true]])("refuses unsupported native history %s ephemeral=%s", async (format, ephemeral) => {
    const h = await harness({ "thread/read": () => metadata(format, ephemeral) });
    expect(await h.session.controls.revert({ kind: "before_turn", id: "turn" })).toMatchObject({ status: "unsupported" });
    expect(h.writes.some(r => r.method === "thread/revert")).toBe(false);
    await h.session.close();
  });

  it("correlates steering to the active turn and refuses stale identities without sending", async () => {
    const h = await harness({ "turn/start": () => ({ turn: { id: "active-turn" } }), "turn/steer": p => ({ turnId: p.expectedTurnId }) });
    const turn = await h.session.send("start");
    await Promise.resolve();
    expect(h.session.controls.activeTurnId).toBe("active-turn");
    const message = { content: [{ type: "text" as const, text: "focus on tests" }] };
    expect(await h.session.controls.steer(message, "previous-turn")).toMatchObject({ status: "rejected", code: "stale_turn" });
    expect(await h.session.controls.steer(message, "active-turn")).toEqual({ status: "ok", value: { turnId: "active-turn" } });
    expect(h.writes.filter(r => r.method === "turn/steer")).toHaveLength(1);
    await h.session.close();
    await turn.result.catch(() => {});
  });

  it("does not turn a mismatched native steering acknowledgement into acceptance", async () => {
    const h = await harness({ "turn/start": () => ({ turn: { id: "active-turn" } }), "turn/steer": () => ({ turnId: "another-turn" }) });
    const turn = await h.session.send("start"); await Promise.resolve();
    expect(await h.session.controls.steer({ content: [{ type: "text", text: "steer" }] }, "active-turn")).toMatchObject({ status: "failed", code: "turn_mismatch", mayHaveApplied: true });
    await h.session.close(); await turn.result.catch(() => {});
  });

  it("preserves content order, image sources and outputSchema on persistent turns", async () => {
    const h = await harness({ "turn/start": () => ({ turn: { id: "native-turn" } }) });
    const message = { content: [{ type: "text" as const, text: "inspect" }, { type: "image" as const, source: { type: "base64" as const, mediaType: "image/png", data: "AA==" } }, { type: "text" as const, text: "then describe" }, { type: "image" as const, source: { type: "file" as const, path: "/tmp/photo.png" } }], outputSchema: { type: "object" } };
    const result = await h.session.controls.sendMessage(message);
    expect(h.writes.find(r => r.method === "turn/start")?.params).toMatchObject({ input: codexMessageInput(message), outputSchema: { type: "object" } });
    await h.session.close(); if (result.status === "ok") await result.value.result.catch(() => {});
  });

  it("rejects an unverified configured output schema before starting any turn", async () => {
    const h = await harness({}, null, false, false, { config: { outputSchema: { type: "object" } } });
    try {
      await expect(h.session.send("plain caller with configured schema")).rejects.toThrow("not supported");
      expect(await h.session.controls.sendMessage({ content: [{ type: "text", text: "structured caller" }] })).toMatchObject({ status: "unsupported" });
      expect(h.session.state).toBe("idle");
      expect(h.session.controls.activeTurnId).toBeNull();
      expect(h.writes.some(request => request.method === "turn/start")).toBe(false);
    } finally { await h.session.close(); }
  });

  it("retains the existing explicit one-shot schema path without a persistent control profile", async () => {
    const h = await harness({ "turn/start": () => ({ turn: { id: "native-turn" } }) }, null);
    const turn = await h.session.sendTurn("one-shot", undefined, { outputSchema: { type: "object" } });
    expect(h.writes.find(request => request.method === "turn/start")?.params.outputSchema).toEqual({ type: "object" });
    await h.session.close(); await turn.result.catch(() => {});
  });

  it("applies model and effort only to subsequent native turns", async () => {
    const h = await harness({ "turn/start": () => ({ turn: { id: "native-turn" } }) });
    expect(await h.session.controls.reconfigure({ model: "new-model", effort: "high" })).toEqual({ status: "ok", value: { applied: { model: "new-model", effort: "high" }, mode: "next_turn" } });
    expect(h.writes.some(r => r.method === "turn/start")).toBe(false);
    const turn = await h.session.send("next");
    expect(h.writes.find(r => r.method === "turn/start")?.params).toMatchObject({ model: "new-model", effort: "high" });
    await h.session.close(); await turn.result.catch(() => {});
  });

  it("uses app-server process ids for native list and terminate", async () => {
    const h = await harness({ "thread/backgroundTerminals/list": () => ({ data: [{ processId: "42", command: "server", cwd: "/tmp" }], nextCursor: null }),
      "thread/backgroundTerminals/terminate": p => ({ terminated: p.processId === "42" }),
    });
    expect(await h.session.controls.listBackgroundProcesses()).toMatchObject({ status: "ok", value: [{ id: "42", command: "server" }] });
    expect(await h.session.controls.terminateBackgroundProcess("42")).toEqual({ status: "ok", value: { terminated: true } });
    await h.session.close();
  });

  it("uses native thread/settings/update when its schema is available", async () => {
    const h = await harness({}, codexControlCapabilities, true);
    expect(await h.session.controls.reconfigure({ model: "next-model", effort: "high", serviceTier: "default" })).toMatchObject({ status: "ok", value: { mode: "next_turn" } });
    expect(h.writes.find(r => r.method === "thread/settings/update")?.params).toEqual({ threadId: "root-thread", model: "next-model", effort: "high", serviceTier: "default" });
    expect(h.writes.some(r => r.method === "turn/start")).toBe(false);
    await h.session.close();
  });

  it("keeps the previous configuration when native settings acknowledgement fails", async () => {
    const h = await harness({ "thread/settings/update": () => ({ error: "Method not found: thread/settings/update" }), "turn/start": () => ({ turn: { id: "native-turn" } }) }, codexControlCapabilities, true);
    expect(await h.session.controls.reconfigure({ model: "unaccepted-model" })).toMatchObject({ status: "unsupported" });
    const turn = await h.session.send("still original");
    expect(h.writes.find(r => r.method === "turn/start")?.params.model).toBe("gpt-test");
    await h.session.close(); await turn.result.catch(() => {});
  });

  it("resolves native collaboration modes and carries later model changes into their settings", async () => {
    const h = await harness({ "collaborationMode/list": () => ({ data: [{ name: "Plan", mode: "plan", model: "catalog-model", reasoning_effort: "medium" }] }),
      "turn/start": () => ({ turn: { id: "native-turn" } }),
    });
    expect(await h.session.controls.reconfigure({ modeId: "missing" })).toMatchObject({ status: "rejected", code: "invalid_input" });
    expect(await h.session.controls.reconfigure({ modeId: "plan" })).toMatchObject({ status: "ok", value: { mode: "next_turn" } });
    await h.session.controls.reconfigure({ model: "new-model", effort: "high" });
    const turn = await h.session.send("plan");
    expect(h.writes.find(r => r.method === "turn/start")?.params).toMatchObject({ collaborationMode: { mode: "plan", settings: { model: "new-model", reasoning_effort: "high", developer_instructions: null } } });
    await h.session.close(); await turn.result.catch(() => {});
  });

  it("keeps unverified runtimes unsupported, and returns typed unsupported for unknown methods", async () => {
    const old = await harness({}, null);
    expect(old.session.controls.capabilities.backgroundProcesses).toBe(false);
    expect(await old.session.controls.terminateBackgroundProcess("42")).toMatchObject({ status: "unsupported" });
    expect(old.writes.some(r => r.method === "thread/backgroundTerminals/terminate")).toBe(false);
    await old.session.close();
    const newer = await harness({ "thread/fork": () => ({ error: "Method not found: thread/fork" }) });
    expect(await newer.session.controls.fork({ kind: "latest" })).toMatchObject({ status: "unsupported" });
    await newer.session.close();
  });

  it("settles a pending native operation when its transport crashes", async () => {
    const h = await harness({ "thread/fork": () => undefined });
    const result = h.session.controls.fork({ kind: "latest" });
    h.proc.emit("exit", 1, null);
    expect(await result).toMatchObject({ status: "failed", mayHaveApplied: true });
  });

  it("rejects new sends while a native history edit is pending", async () => {
    const h = await harness({ "thread/fork": () => undefined });
    const fork = h.session.controls.fork({ kind: "latest" });
    await expect(h.session.send("racing turn")).rejects.toThrow("history control");
    h.proc.emit("exit", 1, null);
    await fork;
  });

  it("fails malformed or cycling native pagination without claiming a snapshot", async () => {
    const h = await harness({ "thread/read": () => metadata(), "thread/turns/list": () => ({ data: [], nextCursor: "same" }) });
    expect(await h.session.controls.snapshot()).toMatchObject({ status: "failed", mayHaveApplied: false });
    await h.session.close();
  });

  it("aborts the entire snapshot deadline and cleans its pending native page", async () => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    const h = await harness({ "thread/read": () => metadata(), "thread/turns/list": () => { controller.abort(new Error("whole snapshot deadline")); return undefined; } });
    try {
      expect(await h.session.controls.snapshot()).toMatchObject({ status: "failed", reason: "whole snapshot deadline", mayHaveApplied: false });
      expect((h.session as unknown as { _pendingRpc: Map<number, unknown> })._pendingRpc.size).toBe(0);
    } finally { timeout.mockRestore(); await h.session.close(); }
  });
});
