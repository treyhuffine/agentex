import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getProvider, providerConversations, restartSession, type AgentSession, type SessionContext, type StreamEvent } from "../../../src/index.js";
import { ANSWER_SCHEMA, installed, ok, PIXEL, sandbox, startFakeModel, type FakeModel } from "../../fixtures/fake-model.js";

const claude = getProvider("claude");
const conversations = providerConversations(claude);
const say = async (session: AgentSession, prompt: string) => (await session.send(prompt)).result;
const NOWHERE = "00000000-0000-4000-8000-000000000000";

describe.skipIf(!installed("claude"))("real Claude Code controls", () => {
  let model: FakeModel;
  let box: Awaited<ReturnType<typeof sandbox>>;
  let context: SessionContext;
  const open = new Set<AgentSession>();
  const start = async (extra: Partial<SessionContext> = {}) => {
    const session = await claude.createSession!({ ...context, ...extra, config: { ...context.config, ...extra.config } });
    open.add(session);
    return session;
  };

  beforeAll(async () => {
    [model, box] = await Promise.all([startFakeModel(), sandbox()]);
    context = {
      cwd: box.cwd,
      env: {
        CLAUDE_CONFIG_DIR: box.home, ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: "sk-ant-fake", CLAUDE_CODE_OAUTH_TOKEN: "",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
      config: { skipPermissions: true, model: "claude-opus-4-8" },
    };
  });
  afterAll(async () => {
    await Promise.all([...open].map((session) => session.close()));
    await model?.close();
    await box?.remove();
  });

  it("reads and forks a conversation that is still open", async () => {
    const session = await start();
    const uuids: string[] = [];
    for (const prompt of ["ALPHA", "BRAVO", "CHARLIE"]) {
      const { uuid, result } = await session.send(prompt);
      uuids.push(uuid);
      expect(await result).toMatchObject({ status: "completed", conversationTurnId: uuid });
    }
    const id = session.sessionId!;
    const { turns, complete } = ok(await conversations.read(id, context));
    // The id send() gave is the turn's id.
    expect(turns.map(({ id, prompt }) => ({ id, prompt }))).toEqual([{ id: uuids[0], prompt: "ALPHA" }, { id: uuids[1], prompt: "BRAVO" }, { id: uuids[2], prompt: "CHARLIE" }]);
    expect(complete).toBe(true);

    const forks = await Promise.all([
      conversations.fork(id, { kind: "latest" }, context),
      conversations.fork(id, { kind: "before_turn", turnId: turns[2]!.id }, context),
      conversations.fork(id, { kind: "after_turn", turnId: turns[0]!.id }, context),
      conversations.fork(id, { kind: "after_turn", turnId: turns[2]!.id }, context),
    ]);
    const prompts = async (result: (typeof forks)[number]) => ok(await conversations.read(ok(result).sessionId, context)).turns.map((turn) => turn.prompt);
    expect(await Promise.all(forks.map(prompts))).toEqual([
      ["ALPHA", "BRAVO", "CHARLIE"], ["ALPHA", "BRAVO"], ["ALPHA"], ["ALPHA", "BRAVO", "CHARLIE"],
    ]);

    const branch = await start({ sessionParams: { sessionId: ok(forks[2]!).sessionId } });
    await say(branch, "DELTA");
    const seen = (await model.waitFor((request) => request.conversation.includes("DELTA"))).conversation;
    expect([seen.includes("ALPHA"), seen.includes("BRAVO")]).toEqual([true, false]);
    expect((await say(session, "ECHO")).status).toBe("completed");
    expect(ok(await conversations.read(id, context)).turns.map((turn) => turn.prompt)).toEqual(["ALPHA", "BRAVO", "CHARLIE", "ECHO"]);

    expect(await conversations.fork(id, { kind: "after_turn", turnId: NOWHERE }, context)).toMatchObject({ status: "rejected", code: "invalid_boundary" });
    expect(await conversations.fork(id, { kind: "before_turn", turnId: turns[0]!.id }, context)).toMatchObject({ status: "rejected", code: "invalid_boundary" });
    expect(await conversations.read(NOWHERE, context)).toMatchObject({ status: "rejected", code: "not_found" });
    expect(await conversations.fork(NOWHERE, { kind: "latest" }, context)).toMatchObject({ status: "rejected", code: "not_found" });
  }, 60_000);

  it("changes model and effort on a live session, and keeps them across a restart", async () => {
    const session = await start();
    await say(session, "SETTINGS none");
    ok(await session.controls!.reconfigure({ model: "claude-sonnet-4-6", effort: "high" }));
    await say(session, "SETTINGS one");
    const main = (prompt: string) => model.waitFor((request) => request.conversation.includes(prompt) && !!request.body["stream"]);
    expect((await main("SETTINGS one")).body).toMatchObject({ model: "claude-sonnet-4-6", output_config: { effort: "high" } });
    ok(await session.controls!.reconfigure({ effort: "low" }));
    await say(session, "SETTINGS two");
    expect((await main("SETTINGS two")).body).toMatchObject({ model: "claude-sonnet-4-6", output_config: { effort: "low" } });

    const restarted = ok(await restartSession(claude, session, context, { outputSchema: ANSWER_SCHEMA }));
    open.add(restarted.session);
    expect(session.state).toBe("closed");
    const turn = await say(restarted.session, "SETTINGS three");
    expect(turn).toMatchObject({ status: "completed", structuredOutput: { answer: "yes" } });
    const third = await main("SETTINGS three");
    expect(third.body).toMatchObject({ model: "claude-sonnet-4-6", output_config: { effort: "low" } });
    expect(third.conversation).toContain("SETTINGS one");
  }, 60_000);

  it("leaves ultra effort for a lower one", async () => {
    const session = await start();
    ok(await session.controls!.reconfigure({ effort: "ultra" }));
    ok(await session.controls!.reconfigure({ effort: "medium" }));
    await say(session, "LOWERED");
    const { body } = await model.waitFor((request) => request.conversation.includes("LOWERED") && !!request.body["stream"]);
    expect(body).toMatchObject({ output_config: { effort: "medium" } });
  }, 30_000);

  it("sends an image, and refuses what it can't do", async () => {
    const session = await start();
    const { result } = await session.send({ content: [{ type: "text", text: "PICTURE" }, { type: "image", source: { type: "base64", mediaType: "image/png", data: PIXEL } }] });
    expect((await result).status).toBe("completed");
    expect((await model.waitFor((request) => request.conversation.includes("PICTURE") && !!request.body["stream"])).conversation).toContain('"type":"image"');
    await expect(session.send({ content: [{ type: "text", text: "x" }], outputSchema: ANSWER_SCHEMA })).rejects.toMatchObject({ code: "unsupported_message" });
    expect(await session.controls!.revert("anything")).toMatchObject({ status: "unsupported" });
    expect(await session.controls!.steer("anything", "turn")).toMatchObject({ status: "unsupported" });
  }, 30_000);

  it("reports an interrupted turn, and carries on after it", async () => {
    const session = await start();
    const { result } = await session.send("HOLD and stop");
    await model.waitFor((request) => request.conversation.includes("HOLD and stop"));
    expect(await session.controls!.reconfigure({ effort: "low" })).toMatchObject({ status: "rejected", code: "busy" });
    await session.interrupt();
    expect((await result).status).toBe("aborted");
    expect((await say(session, "carry on")).status).toBe("completed");
    expect(ok(await conversations.read(session.sessionId!, context)).turns.map((turn) => turn.prompt)).toEqual(["HOLD and stop", "carry on"]);
  }, 30_000);

  it("gives a message that waited its own answer, and won't restart before it", async () => {
    const session = await start();
    const first = await session.send("HOLD the first");
    await model.waitFor((request) => request.conversation.includes("HOLD the first"));
    const second = await session.send("WAITED");
    const givenUp = new AbortController();
    const third = await session.send("NEVERSENT", { signal: givenUp.signal });
    givenUp.abort();
    expect((await third.result).status).toBe("aborted");
    // Give Claude time to queue the second and drop the third.
    await new Promise((resolve) => setTimeout(resolve, 300));
    model.release();
    const one = await first.result;
    expect(one).toMatchObject({ status: "completed", conversationTurnId: first.uuid });
    expect(await restartSession(claude, session, context, { model: "claude-sonnet-4-6" })).toMatchObject({ status: "rejected", code: "busy" });
    const two = await second.result;
    expect(two).toMatchObject({ status: "completed", conversationTurnId: second.uuid });
    expect(two.summary).not.toBe(one.summary);
    expect(session.state).toBe("idle");
    const { turns } = ok(await conversations.read(session.sessionId!, context));
    expect(turns.map(({ id, prompt }) => ({ id, prompt }))).toEqual([{ id: first.uuid, prompt: "HOLD the first" }, { id: second.uuid, prompt: "WAITED" }]);
    expect(model.requests.some((request) => request.conversation.includes("NEVERSENT"))).toBe(false);
  }, 30_000);

  it("answers a message taken into a running turn with that turn's answer", async () => {
    const session = await start();
    model.callTool("Bash", { command: "sleep 2", description: "Wait" });
    const first = await session.send("run a command");
    await model.waitFor((request) => request.conversation.includes("run a command") && !!request.body["stream"]);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const second = await session.send("JOINED");
    const [one, two] = await Promise.all([first.result, second.result]);
    expect(one).toMatchObject({ status: "completed", summary: expect.stringContaining("reply") });
    expect(two).toMatchObject({ status: "completed", summary: one.summary });
    // Claude saves the joining message as a turn, and the answer is in it.
    const saved = ok(await conversations.read(session.sessionId!, context)).turns.at(-1);
    expect([one.conversationTurnId, two.conversationTurnId, saved]).toMatchObject([second.uuid, second.uuid, { id: second.uuid, prompt: "JOINED" }]);
    expect(session.state).toBe("idle");
  }, 30_000);

  it("leaves plan mode with a restart", async () => {
    const planning = { ...context, config: { ...context.config, planMode: true } };
    const session = await start(planning);
    await say(session, "PLANNING");
    const restarted = ok(await restartSession(claude, session, planning, { planMode: false }));
    open.add(restarted.session);
    model.callTool("Bash", { command: "echo ran > ran.txt", description: "Write" });
    expect((await say(restarted.session, "write it")).status).toBe("completed");
    expect(await readFile(join(box.cwd, "ran.txt"), "utf8")).toBe("ran\n");
  }, 30_000);

  it("stops one command left running", async () => {
    const tasks: Extract<StreamEvent, { type: "background_task" }>[] = [];
    const seen = (matches: (event: (typeof tasks)[number]) => boolean) => vi.waitFor(() => { const found = tasks.find(matches); expect(found).toBeDefined(); return found!; }, 10_000);
    const session = await start({ onEvent: (event) => { if (event.type === "background_task") tasks.push(event); } });
    model.callTool("Bash", { command: "sleep 300", description: "Wait", run_in_background: true });
    expect((await say(session, "start a server")).status).toBe("completed");
    const { taskId } = await seen((event) => event.phase === "started");
    expect(ok(await session.controls!.stopTask(taskId))).toEqual({ accepted: true });
    expect(await seen((event) => event.taskId === taskId && event.phase === "completed")).toMatchObject({ status: "stopped" });
  }, 30_000);

  it("answers a one-shot run with the schema's JSON", async () => {
    const result = await claude.execute({ prompt: "ONESHOT", ...context, config: { ...context.config, outputSchema: ANSWER_SCHEMA } });
    expect(result).toMatchObject({ status: "completed", structuredOutput: { answer: "yes" } });
  }, 30_000);
});
