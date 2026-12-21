import { afterEach, describe, expect, it, vi } from "vitest";
import { PiSession } from "../../../src/providers/pi/session.js";
import type { ChildProcess } from "node:child_process";

function fixture() {
  const writes: Record<string, unknown>[] = [];
  const session = new PiSession({});
  const internal = session as unknown as { proc: ChildProcess; _sessionPath: string; handleLine(line: string): void };
  internal.proc = { stdin: { write: (line: string) => { writes.push(JSON.parse(line)); return true; }, destroyed: false }, kill: () => true, killed: false } as unknown as ChildProcess;
  internal._sessionPath = "/tmp/source-pi-session.jsonl";
  return { session, writes, ack(data: Record<string, unknown> = {}, success = true, error?: string) {
    const command = writes.at(-1)!;
    internal.handleLine(JSON.stringify({ id: command.id, type: "response", command: command.type, success, data, error }));
  } };
}
const tick = () => new Promise<void>(resolve => queueMicrotask(resolve));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("Pi native control plane", () => {
  it("reads native history and exposes native fork entry identities", async () => {
    const { session, writes, ack } = fixture();
    const snapshot = session.controls.snapshot();
    expect(writes.at(-1)?.type).toBe("get_messages");
    ack({ messages: [{ role: "user", content: [{ type: "text", text: "original" }] }] });
    await tick();
    expect(writes.at(-1)?.type).toBe("get_fork_messages");
    ack({ messages: [{ entryId: "native-entry", text: "original" }] });
    const result = await snapshot;
    expect(result.status).toBe("ok");
    if (result.status === "ok") expect(result.value).toMatchObject({ complete: true, sessionId: session.sessionId, entries: [{ id: "native-entry", kind: "message" }] });
    await session.close();
  });

  it("forks through a separate native worker and leaves the original session untouched", async () => {
    const { session, writes } = fixture();
    const commands: Record<string, unknown>[] = [];
    const killed = vi.fn();
    vi.spyOn(PiSession.prototype, "connect").mockImplementation(async function () {
      const worker = this as unknown as { proc: ChildProcess; handleLine(line: string): void };
      worker.proc = { stdin: { destroyed: false, write: (line: string) => {
        const command = JSON.parse(line);
        commands.push(command);
        queueMicrotask(() => worker.handleLine(JSON.stringify({ type: "response", id: command.id, command: command.type, success: true, data: command.type === "fork" ? { cancelled: false } : { sessionFile: "/tmp/native-fork.jsonl" } })));
        return true;
      } }, killed: false, kill: killed } as unknown as ChildProcess;
    });
    expect(await session.controls.fork({ kind: "before_message", id: "entry-native" })).toEqual({ status: "ok", value: { sessionId: "/tmp/native-fork.jsonl" } });
    expect(commands.map(command => command.type)).toEqual(["fork", "get_state"]);
    expect(commands[0]?.entryId).toBe("entry-native");
    expect(writes).toEqual([]);
    expect(session.sessionId).toBe("/tmp/source-pi-session.jsonl");
    expect(killed).toHaveBeenCalledTimes(1);
    await session.close();
  });

  it("preserves native images and handles a rejected prompt without hanging", async () => {
    const { session, writes, ack } = fixture();
    const sent = await session.controls.sendMessage({ content: [{ type: "text", text: "look" }, { type: "image", source: { type: "base64", data: "AAAA", mediaType: "image/png" } }] });
    expect(writes.at(-1)).toMatchObject({ type: "prompt", message: "look", images: [{ type: "image", data: "AAAA", mimeType: "image/png" }] });
    expect(sent.status).toBe("ok");
    ack({}, false, "Image rejected by native model");
    if (sent.status === "ok") expect(await sent.value.result).toMatchObject({ status: "failed", errorMessage: "Image rejected by native model" });
    await session.close();
  });

  it("acknowledges model/thinking changes and reports native readback", async () => {
    const { session, writes, ack } = fixture();
    const change = session.controls.reconfigure({ model: "anthropic/sonnet", thinking: "high" });
    expect(writes.at(-1)).toMatchObject({ type: "set_model", provider: "anthropic", modelId: "sonnet" });
    ack(); await tick();
    expect(writes.at(-1)).toMatchObject({ type: "set_thinking_level", level: "high" });
    ack(); await tick();
    expect(writes.at(-1)?.type).toBe("get_state");
    ack({ model: { provider: "anthropic", id: "sonnet" }, thinkingLevel: "medium" });
    expect(await change).toEqual({ status: "ok", value: { mode: "live", applied: { model: "anthropic/sonnet", thinking: "medium" } } });
    await session.close();
  });

  it("returns unsupported for an old native command and bounds a hung command", async () => {
    const { session, ack } = fixture();
    const old = session.controls.snapshot();
    ack({}, false, "Unknown command: get_messages");
    expect((await old).status).toBe("unsupported");
    vi.useFakeTimers();
    const hung = session.controls.snapshot();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(await hung).toMatchObject({ status: "failed", mayHaveApplied: false });
    await session.close();
  });

  it("settles pending native controls on transport closure and refuses unsupported semantics", async () => {
    const { session } = fixture();
    const pending = session.controls.snapshot();
    await session.close();
    expect((await pending).status).toBe("failed");
    expect((await session.controls.steer({ content: [{ type: "text", text: "change" }] }, "old-turn")).status).toBe("unsupported");
    expect((await session.controls.revert({ kind: "before_message", id: "entry" })).status).toBe("unsupported");
  });
});
