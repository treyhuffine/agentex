import type { ChildProcess } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getProvider, providerConversations } from "../../../src/index.js";
import { PiSession } from "../../../src/providers/pi/session.js";

const command = resolve(import.meta.dirname, "../../fixtures/mock-pi-rpc.mjs");
const conversations = providerConversations(getProvider("pi"));
const temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

const entry = (id: string, parentId: string | null, role: string, content: unknown = id) => ({ type: "message", id, parentId, message: { role, content } });
async function saved(entries: object[] = [
  entry("u1", null, "user"), entry("a1", "u1", "assistant"),
  { type: "model_change", id: "x1", parentId: "a1" },
  // A branch the person left, then the one they continued.
  entry("u2-old", "x1", "user"), entry("a2-old", "u2-old", "assistant"),
  entry("u2", "x1", "user", [{ type: "text", text: "second" }, { type: "image", data: "" }]), entry("a2", "u2", "assistant"), entry("t2", "a2", "toolResult"),
]) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "agentex-pi-controls-")));
  temporary.push(dir);
  const file = join(dir, "original.jsonl"), log = join(dir, "log.jsonl");
  const content = [{ type: "session", version: 3, id: "s", cwd: dir }, ...entries].map((line) => JSON.stringify(line)).join("\n") + "\n";
  await writeFile(file, content);
  const context = (MOCK_PI = "") => ({ env: { MOCK_PI, MOCK_PI_LOG: log }, config: { command } });
  return { dir, file, content, context, sent: async () => (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>) };
}

describe("Pi conversations", () => {
  it("reads the branch in use, without starting Pi", async () => {
    const { file } = await saved();
    expect(await conversations.read(file, { config: { command: "/no/such/pi" } })).toMatchObject({ status: "ok", value: { sessionId: file, complete: true, turns: [
      { id: "u1", prompt: "u1", messageIds: ["u1", "a1"] }, { id: "u2", prompt: "second", messageIds: ["u2", "a2", "t2"] },
    ] } });
  });

  it("reads past a line that is still being written, and says what isn't a conversation", async () => {
    const { dir, file, content } = await saved();
    await writeFile(file, `${content}{"type":"message","id":"u3","par`);
    expect(await conversations.read(file)).toMatchObject({ status: "ok", value: { turns: [{ id: "u1" }, { id: "u2" }] } });
    expect(await conversations.read(join(dir, "missing.jsonl"))).toMatchObject({ status: "rejected", code: "not_found" });
    await writeFile(file, '{"hello":"world"}\n');
    expect(await conversations.read(file)).toMatchObject({ status: "rejected", code: "not_found" });
    await writeFile(file, '{"type":"session","id":"s"}\n{"type":"message","message":{"role":"user","content":"x"}}\n');
    expect(await conversations.read(file)).toMatchObject({ status: "unsupported", reason: expect.stringContaining("old Pi format") });
  });

  it("copies a whole conversation, or stops before a message, beside the original", async () => {
    const whole = await saved();
    const forked = { status: "ok", value: { sessionId: join(whole.dir, "forked.jsonl") } };
    expect(await conversations.fork(whole.file, { kind: "latest" }, whole.context())).toEqual(forked);
    expect(await conversations.fork(whole.file, { kind: "after_turn", turnId: "u2" }, whole.context())).toEqual(forked);
    expect(await whole.sent()).toEqual(Array(2).fill([{ args: ["--mode", "rpc", "--fork", whole.file, "--session-dir", whole.dir], cwd: whole.dir }, { type: "get_state" }]).flat());
    const part = await saved();
    expect(await conversations.fork(part.file, { kind: "after_turn", turnId: "u1" }, part.context())).toMatchObject({ status: "ok" });
    expect(await part.sent()).toEqual([{ args: ["--mode", "rpc", "--session", part.file, "--session-dir", part.dir], cwd: part.dir }, { type: "fork", entryId: "u2" }, { type: "get_state" }]);
    expect(await readFile(part.file, "utf8")).toBe(part.content);
  });

  it("starts nothing for a turn it can't fork at", async () => {
    const { file, context, sent } = await saved();
    expect(await conversations.fork(file, { kind: "after_turn", turnId: "u2-old" }, context())).toMatchObject({ status: "rejected", code: "invalid_boundary" });
    expect(await conversations.fork(file, { kind: "before_turn", turnId: "u1" }, context())).toMatchObject({ status: "rejected", code: "invalid_boundary" });
    await expect(sent()).rejects.toThrow("ENOENT");
  });

  it("never reports a fork Pi didn't save", async () => {
    const { file, context } = await saved();
    const fork = (mode: string, signal?: AbortSignal) => conversations.fork(file, { kind: "before_turn", turnId: "u2" }, { ...context(mode), signal });
    expect(await fork("cancel")).toMatchObject({ status: "failed", reason: expect.stringContaining("extension"), mayHaveApplied: false });
    expect(await fork("unwritten")).toMatchObject({ status: "rejected", code: "invalid_boundary" });
    expect(await fork("old")).toMatchObject({ status: "unsupported" });
    expect(await fork("hang", AbortSignal.timeout(300))).toMatchObject({ status: "failed", reason: "Aborted" });
  });
});

describe("Pi live controls", () => {
  function live() {
    const writes: Record<string, unknown>[] = [];
    const session = new PiSession({});
    const internal = session as unknown as { proc: ChildProcess; handleLine(line: string): void };
    internal.proc = { stdin: { write: (line: string) => { writes.push(JSON.parse(line)); return true; }, destroyed: false }, kill: () => true, killed: false } as unknown as ChildProcess;
    return { session, writes, feed: (event: object) => internal.handleLine(JSON.stringify(event)) };
  }

  it("sends images, and fails the turn at once when Pi refuses the prompt", async () => {
    const { session, writes, feed } = live();
    const { uuid, result } = await session.send({ content: [{ type: "text", text: "look" }, { type: "image", source: { type: "base64", data: "AAAA", mediaType: "image/png" } }] });
    expect(writes[0]).toEqual({ id: uuid, type: "prompt", message: "look", images: [{ type: "image", data: "AAAA", mimeType: "image/png" }] });
    feed({ id: "another", type: "response", command: "prompt", success: false, error: "not ours" });
    feed({ id: uuid, type: "response", command: "prompt", success: false, error: "No model selected" });
    expect(await result).toMatchObject({ status: "failed", errorMessage: "No model selected" });
    const next = await session.send("again");
    feed({ id: next.uuid, type: "response", command: "prompt", success: true });
    feed({ type: "agent_end", messages: [] });
    expect((await next.result).status).toBe("completed");
    await session.close();
  });

  it("leaves model and thinking to restartSession(), since Pi would change the person's defaults", async () => {
    const { session, writes } = live();
    expect(await session.controls.reconfigure({ model: "anthropic/x" })).toMatchObject({ status: "unsupported", reason: expect.stringContaining("restartSession()") });
    expect(await session.controls.reconfigure({ thinking: "high" })).toMatchObject({ status: "unsupported" });
    expect(await session.controls.steer("change", "turn")).toMatchObject({ status: "unsupported" });
    expect(writes).toEqual([]);
    await session.close();
  });

  it("settles a turn that is open when the session closes", async () => {
    const { session } = live();
    const { result } = await session.send("long");
    await session.close();
    expect((await result).status).not.toBe("completed");
  });
});
