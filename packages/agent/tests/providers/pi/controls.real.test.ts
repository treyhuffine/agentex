import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getProvider, providerConversations, restartSession, type AgentSession, type SessionContext } from "../../../src/index.js";
import { ANSWER_SCHEMA, installed, ok, PIXEL, sandbox, startFakeModel, type FakeModel } from "../../fixtures/fake-model.js";

const pi = getProvider("pi");
const conversations = providerConversations(pi);
const say = async (session: AgentSession, prompt: string) => (await session.send(prompt)).result;
const command = resolve(import.meta.dirname, "../../../node_modules/.bin/pi");

describe.skipIf(!installed(command))("real Pi controls", () => {
  let model: FakeModel;
  let box: Awaited<ReturnType<typeof sandbox>>;
  let context: SessionContext;
  const open = new Set<AgentSession>();
  const start = async (extra: Partial<SessionContext> = {}) => {
    const session = await pi.createSession!({ ...context, ...extra, config: { ...context.config, ...extra.config } });
    open.add(session);
    return session;
  };

  beforeAll(async () => {
    [model, box] = await Promise.all([startFakeModel(), sandbox()]);
    // Pi sessions live under the home folder, which is read when the adapter loads.
    vi.stubEnv("HOME", box.home);
    const agentDir = join(box.home, "agent");
    await mkdir(agentDir);
    const fake = (id: string) => ({ id, name: id, reasoning: true, input: ["text", "image"], contextWindow: 100_000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
    await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: `${model.url}/v1`, api: "openai-completions", apiKey: "fake", models: [fake("one"), fake("two")] } } }));
    context = { cwd: box.cwd, env: { HOME: box.home, PI_CODING_AGENT_DIR: agentDir }, config: { command, model: "fake/one" } };
  });
  afterAll(async () => {
    await Promise.all([...open].map((session) => session.close()));
    await model?.close();
    await box?.remove();
    vi.unstubAllEnvs();
  });

  it("reads and forks a conversation that is still open", async () => {
    const session = await start();
    for (const prompt of ["ALPHA", "BRAVO", "CHARLIE"]) expect((await say(session, prompt)).status).toBe("completed");
    const id = session.sessionId!;
    const { turns, complete } = ok(await conversations.read(id, context));
    expect({ prompts: turns.map((turn) => turn.prompt), complete }).toEqual({ prompts: ["ALPHA", "BRAVO", "CHARLIE"], complete: true });
    expect(turns.every((turn) => turn.messageIds.length === 2)).toBe(true);

    const original = await readFile(id, "utf8");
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
    expect(await readFile(id, "utf8")).toBe(original);

    const branch = await start({ sessionParams: { sessionId: ok(forks[2]!).sessionId } });
    await say(branch, "DELTA");
    const seen = (await model.waitFor((request) => request.conversation.includes("DELTA"))).conversation;
    expect([seen.includes("ALPHA"), seen.includes("BRAVO")]).toEqual([true, false]);
    expect((await say(session, "ECHO")).status).toBe("completed");
    expect(ok(await conversations.read(id, context)).turns.map((turn) => turn.prompt)).toEqual(["ALPHA", "BRAVO", "CHARLIE", "ECHO"]);

    expect(await conversations.fork(id, { kind: "after_turn", turnId: "missing" }, context)).toMatchObject({ status: "rejected", code: "invalid_boundary" });
    expect(await conversations.fork(id, { kind: "before_turn", turnId: turns[0]!.id }, context)).toMatchObject({ status: "rejected", code: "invalid_boundary" });
    expect(await conversations.read(join(box.home, "missing.jsonl"), context)).toMatchObject({ status: "rejected", code: "not_found" });
  }, 60_000);

  it("changes the model with a restart, and leaves the person's defaults alone", async () => {
    const session = await start();
    await say(session, "SETTINGS one");
    expect(await session.controls!.reconfigure({ model: "fake/two" })).toMatchObject({ status: "unsupported", reason: expect.stringContaining("restartSession") });
    expect(await restartSession(pi, session, context, { planMode: true })).toMatchObject({ status: "unsupported", reason: expect.stringContaining("planMode") });
    const restarted = ok(await restartSession(pi, session, context, { model: "fake/two", thinking: "low" }));
    open.add(restarted.session);
    await say(restarted.session, "SETTINGS two");
    const request = await model.waitFor((sent) => sent.conversation.includes("SETTINGS two"));
    expect(request.body["model"]).toBe("two");
    expect(request.conversation).toContain("SETTINGS one");
    const settings = await readFile(join(box.home, "agent", "settings.json"), "utf8").catch(() => "{}");
    expect(JSON.parse(settings)).not.toHaveProperty("defaultModel");
  }, 30_000);

  it("sends an image, and refuses an output schema", async () => {
    const session = await start();
    const { result } = await session.send({ content: [{ type: "text", text: "PICTURE" }, { type: "image", source: { type: "base64", mediaType: "image/png", data: PIXEL } }] });
    expect((await result).status).toBe("completed");
    expect((await model.waitFor((request) => request.conversation.includes("PICTURE"))).conversation).toContain('"image_url"');
    await expect(start({ config: { outputSchema: ANSWER_SCHEMA } })).rejects.toThrow(/doesn't support output schemas/);
  }, 30_000);

  it("reports an interrupted turn, and carries on after it", async () => {
    const session = await start();
    const { result } = await session.send("HOLD and stop");
    await model.waitFor((request) => request.conversation.includes("HOLD and stop"));
    await session.interrupt();
    expect((await result).status).toBe("aborted");
    expect((await say(session, "carry on")).status).toBe("completed");
  }, 30_000);
});
