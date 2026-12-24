import { existsSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getProvider, providerConversations, restartSession, type AgentSession, type SessionContext, type StreamEvent } from "../../../src/index.js";
import { ANSWER_SCHEMA, installed, ok, PIXEL, sandbox, startFakeModel, type FakeModel } from "../../fixtures/fake-model.js";

const opencode = getProvider("opencode");
const conversations = providerConversations(opencode);
const say = async (session: AgentSession, prompt: string) => (await session.send(prompt)).result;

// The dev dependency is OpenCode 1. OpenCode 2 is the one installed on this computer,
// which package scripts put behind the dev dependency on PATH.
const onPath = (process.env["PATH"] ?? "").split(delimiter).filter((dir) => !dir.includes("node_modules")).map((dir) => join(dir, "opencode"));
const versions = [
  { v2: false, command: resolve(import.meta.dirname, "../../../node_modules/.bin/opencode") },
  { v2: true, command: process.env["AGENTEX_OPENCODE_BIN"] ?? onPath.find((file) => existsSync(file)) ?? "opencode" },
];

describe.each(versions)("real OpenCode controls (OpenCode 2: $v2)", ({ v2, command }) => { describe.skipIf(!installed(command, v2 ? 2 : 1))("installed", () => {
  let model: FakeModel;
  let box: Awaited<ReturnType<typeof sandbox>>;
  let context: SessionContext;
  const open = new Set<AgentSession>();
  const start = async (extra: Partial<SessionContext> = {}) => {
    const session = await opencode.createSession!({ ...context, ...extra, config: { ...context.config, ...extra.config } });
    open.add(session);
    return session;
  };
  const main = (prompt: string) => model.waitFor((request) => request.conversation.includes(prompt) && !!request.body["tools"]);

  beforeAll(async () => {
    [model, box] = await Promise.all([startFakeModel(), sandbox()]);
    const vision = { attachment: true, modalities: { input: ["text", "image"], output: ["text"] } };
    const variants = { low: { reasoningEffort: "low" }, high: { reasoningEffort: "high" } };
    const models = { one: { name: "one", ...vision, variants }, two: { name: "two", ...vision, variants } };
    context = {
      cwd: box.cwd,
      env: {
        XDG_DATA_HOME: resolve(box.home, "data"), XDG_CONFIG_HOME: resolve(box.home, "config"), XDG_CACHE_HOME: resolve(box.home, "cache"), XDG_STATE_HOME: resolve(box.home, "state"),
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: "fake/one", autoupdate: false, provider: { fake: { npm: "@ai-sdk/openai-compatible", name: "fake", options: { baseURL: `${model.url}/v1`, apiKey: "fake" }, models } } }),
      },
      config: { command, skipPermissions: true },
    };
    // The first start installs OpenCode's own files into the empty home.
    await start();
  }, 120_000);
  afterAll(async () => {
    await Promise.all([...open].map((session) => session.close()));
    await model?.close();
    await box?.remove();
  }, 30_000);

  it("reads and forks a conversation that is still open", async () => {
    const session = await start();
    const answers = [];
    for (const prompt of ["ALPHA", "BRAVO", "CHARLIE"]) answers.push(await say(session, prompt));
    const id = session.sessionId!;
    const { turns, complete } = ok(await conversations.read(id, context));
    expect(answers.map(({ status, conversationTurnId }) => ({ status, id: conversationTurnId }))).toEqual(turns.map(({ id }) => ({ status: "completed", id })));
    expect({ prompts: turns.map((turn) => turn.prompt), complete }).toEqual({ prompts: ["ALPHA", "BRAVO", "CHARLIE"], complete: true });
    expect(turns.every((turn) => turn.messageIds.length >= 2)).toBe(true);

    // From another folder, as a host that keeps one process per project would.
    const elsewhere = { ...context, cwd: box.home };
    const forks = [
      await conversations.fork(id, { kind: "latest" }, elsewhere),
      await conversations.fork(id, { kind: "before_turn", turnId: turns[2]!.id }, context),
      await conversations.fork(id, { kind: "after_turn", turnId: turns[0]!.id }, context),
      await conversations.fork(id, { kind: "after_turn", turnId: turns[2]!.id }, context),
    ];
    const prompts = async (result: (typeof forks)[number]) => ok(await conversations.read(ok(result).sessionId, context)).turns.map((turn) => turn.prompt);
    expect(await Promise.all(forks.map(prompts))).toEqual([
      ["ALPHA", "BRAVO", "CHARLIE"], ["ALPHA", "BRAVO"], ["ALPHA"], ["ALPHA", "BRAVO", "CHARLIE"],
    ]);

    const branch = await start({ sessionParams: { sessionId: ok(forks[2]!).sessionId } });
    await say(branch, "DELTA");
    const seen = (await main("DELTA")).conversation;
    expect([seen.includes("ALPHA"), seen.includes("BRAVO")]).toEqual([true, false]);
    expect((await say(session, "ECHO")).status).toBe("completed");
    expect(ok(await conversations.read(id, context)).turns.map((turn) => turn.prompt)).toEqual(["ALPHA", "BRAVO", "CHARLIE", "ECHO"]);

    expect(await conversations.fork(id, { kind: "after_turn", turnId: "msg_missing" }, context)).toMatchObject({ status: "rejected", code: "invalid_boundary" });
    expect(await conversations.fork(id, { kind: "before_turn", turnId: turns[0]!.id }, context)).toMatchObject({ status: "rejected", code: "invalid_boundary" });
    expect(await conversations.read("ses_missing", context)).toMatchObject({ status: "rejected", code: "not_found" });
    expect(await conversations.fork("ses_missing", { kind: "latest" }, context)).toMatchObject({ status: "rejected", code: "not_found" });
  }, 120_000);

  it("reverts to before a turn and forgets it", async () => {
    const session = await start();
    await say(session, "KEEPTHIS");
    await say(session, "DROPTHIS");
    const { turns } = ok(await conversations.read(session.sessionId!, context));
    expect(session.controls!.capabilities.revert).toBe(v2);
    if (!v2) {
      expect(await session.controls!.revert(turns[1]!.id)).toMatchObject({ status: "unsupported" });
      return;
    }
    expect(await session.controls!.revert("msg_missing")).toMatchObject({ status: "rejected", code: "invalid_boundary" });
    const reverted = ok(await session.controls!.revert(turns[1]!.id));
    expect(reverted).toMatchObject({ filesRestored: false, conversation: { complete: true, turns: [{ id: turns[0]!.id, prompt: "KEEPTHIS" }] } });
    await say(session, "NEXTTHING");
    const seen = (await main("NEXTTHING")).conversation;
    expect([seen.includes("KEEPTHIS"), seen.includes("DROPTHIS")]).toEqual([true, false]);
  }, 30_000);

  it("changes settings on a live session, and keeps them across a restart", async () => {
    const config = { planMode: true };
    const session = await start({ config });
    await say(session, "SETTINGS none");
    ok(await session.controls!.reconfigure({ model: "fake/two", effort: "high" }));
    await say(session, "SETTINGS one");
    const first = await main("SETTINGS one");
    expect(first.body).toMatchObject({ model: "two", reasoning_effort: "high" });
    const tools = (request: typeof first) => (request.body["tools"] as { function: { name: string } }[]).map((tool) => tool.function.name).sort();
    // Leaving plan mode for the build agent brings its tools and prompt with it.
    expect(ok(await session.controls!.reconfigure({ modeId: "build" })).applied).toEqual({ modeId: "build", planMode: false });
    await say(session, "SETTINGS two");
    const second = await main("SETTINGS two");
    expect(second.body).toMatchObject({ model: "two", reasoning_effort: "high" });
    expect(tools(second).length).toBeGreaterThan(0);
    expect(await session.controls!.reconfigure({ model: "no-provider" })).toMatchObject({ status: "rejected", code: "invalid_input" });

    const restarted = ok(await restartSession(opencode, session, { ...context, config: { ...context.config, ...config } }, { effort: "low" }));
    open.add(restarted.session);
    await say(restarted.session, "SETTINGS three");
    const third = await main("SETTINGS three");
    expect(third.body).toMatchObject({ model: "two", reasoning_effort: "low" });
    expect(third.conversation).toContain("SETTINGS one");
    expect(tools(third)).toEqual(tools(second));
  }, 60_000);

  it("leaves plan mode with a restart", async () => {
    const planning = { ...context, config: { ...context.config, planMode: true } };
    const session = await start(planning);
    const write = async (from: AgentSession, name: string) => {
      const file = join(box.cwd, name);
      // OpenCode 1 calls the argument filePath, and OpenCode 2 path.
      model.callTool("write", { filePath: file, path: file, content: "x" });
      expect((await say(from, `write ${name}`)).status).toBe("completed");
      return existsSync(file);
    };
    expect(await write(session, "planning.txt")).toBe(false);
    const restarted = ok(await restartSession(opencode, session, planning, { planMode: false }));
    open.add(restarted.session);
    expect(await write(restarted.session, "building.txt")).toBe(true);
  }, 60_000);

  it("sends an image, and an output schema where OpenCode has one", async () => {
    const session = await start();
    const { result } = await session.send({ content: [{ type: "text", text: "PICTURE" }, { type: "image", source: { type: "base64", mediaType: "image/png", data: PIXEL } }] });
    expect((await result).status).toBe("completed");
    expect((await main("PICTURE")).conversation).toContain('"image_url"');
    expect(session.controls!.capabilities.structuredOutput).toBe(v2 ? false : "message");
    const structured = { content: [{ type: "text" as const, text: "STRUCTURED" }], outputSchema: ANSWER_SCHEMA };
    if (v2) {
      await expect(session.send(structured)).rejects.toMatchObject({ code: "unsupported_message" });
      await expect(start({ config: { outputSchema: ANSWER_SCHEMA } })).rejects.toThrow(/doesn't support output schemas/);
      expect(await restartSession(opencode, session, context, { outputSchema: ANSWER_SCHEMA })).toMatchObject({ status: "unsupported", reason: expect.stringContaining("outputSchema") });
      expect(session.state).toBe("idle");
    } else {
      expect(await (await session.send(structured)).result).toMatchObject({ status: "completed", structuredOutput: { answer: "yes" } });
    }
  }, 60_000);

  it("reports an interrupted turn, and carries on after it", async () => {
    const session = await start();
    const { result } = await session.send("HOLD and stop");
    await main("HOLD and stop");
    expect(await session.controls!.reconfigure({ effort: "low" })).toMatchObject({ status: "rejected", code: "busy" });
    await session.interrupt();
    expect((await result).status).toBe("aborted");
    expect((await say(session, "carry on")).status).toBe("completed");
    expect(await session.stopTask("no-such-task")).toEqual({ stopped: false });
  }, 30_000);

  it.skipIf(!v2)("stops one subagent left running", async () => {
    const tasks: Extract<StreamEvent, { type: "background_task" }>[] = [];
    const seen = (matches: (event: (typeof tasks)[number]) => boolean) => vi.waitFor(() => { const found = tasks.find(matches); expect(found).toBeDefined(); return found!; }, 10_000);
    const session = await start({ onEvent: (event) => { if (event.type === "background_task") tasks.push(event); } });
    model.callTool("subagent", { agent: "general", description: "Look around", prompt: "HOLD the subagent" });
    const { result } = await session.send("send a subagent");
    const { taskId } = await seen((event) => event.phase === "started");
    await model.waitFor((request) => request.conversation.includes("HOLD the subagent") && !request.conversation.includes("send a subagent"));
    expect(ok(await session.controls!.stopTask(taskId))).toEqual({ accepted: true });
    expect(await seen((event) => event.taskId === taskId && event.phase === "completed")).toMatchObject({ status: "stopped" });
    model.release();
    expect((await result).status).toBe("completed");
    expect(ok(await session.controls!.stopTask(taskId))).toEqual({ accepted: false });
  }, 30_000);
}); });
