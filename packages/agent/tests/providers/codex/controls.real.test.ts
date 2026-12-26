import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getProvider, providerConversations, restartSession, type AgentSession, type SessionContext } from "../../../src/index.js";
import { ANSWER_SCHEMA, installed, ok, PIXEL, sandbox, startFakeModel, type FakeModel } from "../../fixtures/fake-model.js";

const codex = getProvider("codex");
const conversations = providerConversations(codex);
const say = async (session: AgentSession, prompt: string) => (await session.send(prompt)).result;
const NOWHERE = "00000000-0000-7000-8000-000000000000";

describe.skipIf(!installed("codex"))("real Codex controls", () => {
  let model: FakeModel;
  let box: Awaited<ReturnType<typeof sandbox>>;
  let context: SessionContext;
  const open = new Set<AgentSession>();
  const start = async (extra: Partial<SessionContext> = {}) => {
    const session = await codex.createSession!({ ...context, ...extra, config: { ...context.config, ...extra.config } });
    open.add(session);
    return session;
  };

  beforeAll(async () => {
    [model, box] = await Promise.all([startFakeModel(), sandbox()]);
    await writeFile(join(box.home, "config.toml"), [
      'model = "gpt-5.5"', 'model_provider = "fake"', "[model_providers.fake]", 'name = "fake"',
      `base_url = "${model.url}/v1"`, 'wire_api = "responses"', "requires_openai_auth = false", "supports_websockets = false",
    ].join("\n"));
    context = { cwd: box.cwd, env: { CODEX_HOME: box.home, OPENAI_API_KEY: "" }, config: { skipPermissions: true } };
  });
  afterAll(async () => {
    await Promise.all([...open].map((session) => session.close()));
    await model?.close();
    await box?.remove();
  });

  it("reads and forks a conversation that is still open", async () => {
    const session = await start();
    const answers = [];
    for (const prompt of ["ALPHA", "BRAVO", "CHARLIE"]) answers.push(await say(session, prompt));
    const id = session.sessionId!;
    const { turns, complete } = ok(await conversations.read(id, context));
    expect(answers.map(({ status, conversationTurnId }) => ({ status, id: conversationTurnId }))).toEqual(turns.map(({ id }) => ({ status: "completed", id })));
    expect({ prompts: turns.map((turn) => turn.prompt), complete }).toEqual({ prompts: ["ALPHA", "BRAVO", "CHARLIE"], complete: true });
    expect(turns.every((turn) => turn.messageIds.length >= 2)).toBe(true);

    const [latest, before, after, throughLast] = await Promise.all([
      conversations.fork(id, { kind: "latest" }, context),
      conversations.fork(id, { kind: "before_turn", turnId: turns[2]!.id }, context),
      conversations.fork(id, { kind: "after_turn", turnId: turns[0]!.id }, context),
      conversations.fork(id, { kind: "after_turn", turnId: turns[2]!.id }, context),
    ]);
    const prompts = async (result: typeof latest) => ok(await conversations.read(ok(result).sessionId, context)).turns.map((turn) => turn.prompt);
    expect(await Promise.all([latest, before, after, throughLast].map(prompts))).toEqual([
      ["ALPHA", "BRAVO", "CHARLIE"], ["ALPHA", "BRAVO"], ["ALPHA"], ["ALPHA", "BRAVO", "CHARLIE"],
    ]);

    const branch = await start({ sessionParams: { sessionId: ok(after).sessionId } });
    await say(branch, "DELTA");
    const seen = (await model.waitFor((request) => request.conversation.includes("DELTA"))).conversation;
    expect([seen.includes("ALPHA"), seen.includes("BRAVO")]).toEqual([true, false]);
    expect((await say(session, "ECHO")).status).toBe("completed");
    expect(ok(await conversations.read(id, context)).turns.map((turn) => turn.prompt)).toEqual(["ALPHA", "BRAVO", "CHARLIE", "ECHO"]);

    expect(await conversations.fork(id, { kind: "after_turn", turnId: NOWHERE }, context)).toMatchObject({ status: "rejected", code: "invalid_boundary" });
    expect(await conversations.fork(id, { kind: "before_turn", turnId: turns[0]!.id }, context)).toMatchObject({ status: "rejected", code: "invalid_boundary" });
    expect(await conversations.read(NOWHERE, context)).toMatchObject({ status: "rejected", code: "not_found" });
  }, 60_000);

  it("reverts to before a turn and forgets it", async () => {
    const session = await start();
    await say(session, "KEEPTHIS");
    await say(session, "DROPTHIS");
    const { turns } = ok(await conversations.read(session.sessionId!, context));
    expect(await session.controls!.revert(NOWHERE)).toMatchObject({ status: "rejected", code: "invalid_boundary" });
    const reverted = ok(await session.controls!.revert(turns[1]!.id));
    expect(reverted).toMatchObject({ filesRestored: false, conversation: { complete: true, turns: [{ id: turns[0]!.id, prompt: "KEEPTHIS" }] } });
    await say(session, "NEXTTHING");
    const seen = (await model.waitFor((request) => request.conversation.includes("NEXTTHING"))).conversation;
    expect([seen.includes("KEEPTHIS"), seen.includes("DROPTHIS")]).toEqual([true, false]);
  }, 30_000);

  it("steers the running turn, and only that turn", async () => {
    const session = await start();
    const { result } = await session.send("HOLD this one");
    await model.waitFor((request) => request.conversation.includes("HOLD this one"));
    const turnId = session.controls!.activeTurnId!;
    expect(await session.controls!.steer("too late", NOWHERE)).toMatchObject({ status: "rejected", code: "stale_turn" });
    expect(await session.controls!.revert(turnId)).toMatchObject({ status: "rejected", code: "busy" });
    expect(ok(await session.controls!.steer("ALSO THIS", turnId))).toEqual({ turnId });
    model.release();
    await model.waitFor((request) => request.conversation.includes("ALSO THIS"));
    model.release();
    expect((await result).status).toBe("completed");
    expect(session.controls!.activeTurnId).toBeNull();
    expect(ok(await conversations.read(session.sessionId!, context)).turns).toMatchObject([{ id: turnId, prompt: "HOLD this one" }]);
    expect(await session.controls!.steer("too late", turnId)).toMatchObject({ status: "rejected", code: "stale_turn" });
  }, 30_000);

  it("changes settings on a live session, and keeps them across a restart", async () => {
    await writeFile(join(box.cwd, "brief.md"), "HOSTBRIEF");
    const session = await start({ config: { instructionsFile: join(box.cwd, "brief.md") } });
    ok(await session.controls!.reconfigure({ model: "gpt-5.4", effort: "low" }));
    await say(session, "SETTINGS one");
    const first = await model.waitFor((request) => request.conversation.includes("SETTINGS one"));
    expect(first.body).toMatchObject({ model: "gpt-5.4", reasoning: { effort: "low" } });

    ok(await session.controls!.reconfigure({ modeId: "plan", effort: "high" }));
    await say(session, "SETTINGS two");
    const second = await model.waitFor((request) => request.conversation.includes("SETTINGS two"));
    expect(second.body).toMatchObject({ model: "gpt-5.4", reasoning: { effort: "high" } });
    // Codex adds its own plan instructions, and the host's stay.
    expect(second.conversation).toContain("HOSTBRIEF");
    expect(second.conversation).toMatch(/collaboration_mode>.*Plan/s);
    expect(await session.controls!.reconfigure({ modeId: "no-such-mode" })).toMatchObject({ status: "rejected", code: "invalid_input" });
    expect(await session.controls!.reconfigure({ thinking: "high" })).toMatchObject({ status: "unsupported" });

    const restarted = ok(await restartSession(codex, session, { ...context, config: { ...context.config, instructionsFile: join(box.cwd, "brief.md") } }, { outputSchema: ANSWER_SCHEMA }));
    open.add(restarted.session);
    expect(session.state).toBe("closed");
    expect((await say(restarted.session, "SETTINGS three")).structuredOutput).toEqual({ answer: "yes" });
    const third = await model.waitFor((request) => request.conversation.includes("SETTINGS three"));
    expect(third.body).toMatchObject({ model: "gpt-5.4", reasoning: { effort: "high" } });
    expect(third.conversation).toContain("SETTINGS one");
  }, 60_000);

  it("starts in the configured mode", async () => {
    const session = await start({ config: { modeId: "plan" } });
    await say(session, "STARTMODE");
    expect((await model.waitFor((request) => request.conversation.includes("STARTMODE"))).conversation).toMatch(/collaboration_mode>.*Plan/s);
  }, 30_000);

  it("reopens in a mode with a new model, and goes back to plain answers", async () => {
    const planning = { ...context, config: { ...context.config, modeId: "plan", model: "gpt-5.4", outputSchema: ANSWER_SCHEMA } };
    const session = await start(planning);
    expect((await say(session, "REOPEN one")).structuredOutput).toEqual({ answer: "yes" });
    const restarted = ok(await restartSession(codex, session, planning, { model: "gpt-5.5", outputSchema: null }));
    open.add(restarted.session);
    expect(await say(restarted.session, "REOPEN two")).not.toHaveProperty("structuredOutput");
    const request = await model.waitFor((sent) => sent.conversation.includes("REOPEN two"));
    expect(request.body["model"]).toBe("gpt-5.5");
    expect(request.conversation).toMatch(/collaboration_mode>.*Plan/s);
  }, 60_000);

  it("sends images and an output schema with one message", async () => {
    const session = await start();
    const { result } = await session.send({
      content: [{ type: "text", text: "PICTURE" }, { type: "image", source: { type: "base64", mediaType: "image/png", data: PIXEL } }],
      outputSchema: ANSWER_SCHEMA,
    });
    expect((await result).structuredOutput).toEqual({ answer: "yes" });
    const request = await model.waitFor((sent) => sent.conversation.includes("PICTURE"));
    expect(request.conversation).toContain('"input_image"');
    expect(request.body["text"].format).toMatchObject({ type: "json_schema", schema: ANSWER_SCHEMA });
    expect(await say(session, "plain again")).not.toHaveProperty("structuredOutput");
  }, 30_000);

  it("reports an interrupted turn, and carries on after it", async () => {
    const session = await start();
    const { result } = await session.send("HOLD and stop");
    await model.waitFor((request) => request.conversation.includes("HOLD and stop"));
    await session.interrupt();
    expect((await result).status).toBe("aborted");
    expect((await say(session, "carry on")).status).toBe("completed");
  }, 30_000);

  it("lists and ends a command left running", async () => {
    const session = await start();
    expect((await say(session, "nothing running")).status).toBe("completed");
    expect(ok(await session.controls!.listBackgroundProcesses())).toEqual([]);
    model.callTool("exec_command", { cmd: "echo up; sleep 300", yield_time_ms: 300 });
    expect((await say(session, "start a server")).status).toBe("completed");
    const [process, ...others] = ok(await session.controls!.listBackgroundProcesses());
    expect(others).toEqual([]);
    expect(process).toMatchObject({ command: expect.stringContaining("sleep 300"), cwd: box.cwd });
    expect(ok(await session.controls!.terminateBackgroundProcess(process!.id))).toEqual({ terminated: true });
    expect(ok(await session.controls!.listBackgroundProcesses())).toEqual([]);
    expect(ok(await session.controls!.terminateBackgroundProcess(process!.id))).toEqual({ terminated: false });
  }, 30_000);

  it("answers a one-shot run with the schema's JSON", async () => {
    const run = (extra: object) => codex.execute({ prompt: "ONESHOT", cwd: box.cwd, env: context.env, config: { extraArgs: ["--skip-git-repo-check"], outputSchema: ANSWER_SCHEMA, ...extra } });
    const first = await run({});
    expect(first).toMatchObject({ status: "completed", structuredOutput: { answer: "yes" } });
    const resumed = await codex.execute({ prompt: "ONESHOT again", cwd: box.cwd, env: context.env, sessionParams: first.sessionParams, config: { extraArgs: ["--skip-git-repo-check"], outputSchema: ANSWER_SCHEMA } });
    expect(resumed).toMatchObject({ status: "completed", structuredOutput: { answer: "yes" }, sessionDisplayId: first.sessionDisplayId });
  }, 30_000);
});
