import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getProvider, type AgentSession, type SessionContext, type StreamEvent } from "../../../src/index.js";
import { installed, sandbox, startFakeModel, type FakeModel } from "../../fixtures/fake-model.js";

const codex = getProvider("codex");
/** Long enough for Codex to have started another turn, had it meant to. */
const quiet = () => new Promise((resolve) => setTimeout(resolve, 1500));

describe.skipIf(!installed("codex"))("real Codex goals", () => {
  let model: FakeModel;
  let box: Awaited<ReturnType<typeof sandbox>>;
  let context: SessionContext;
  const open = new Set<AgentSession>();
  const start = async (extra: Partial<SessionContext> = {}) => {
    const events: StreamEvent[] = [];
    const session = await codex.createSession!({ ...context, ...extra, onEvent: (event) => { events.push(event); } });
    open.add(session);
    const saw = (type: StreamEvent["type"], count = 1) =>
      vi.waitFor(() => expect(events.filter((event) => event.type === type).length).toBeGreaterThanOrEqual(count), { timeout: 10_000 });
    const goals = () => events.flatMap((event) => event.type === "goal_status" ? [event.status] : []).filter((status, index, all) => status !== all[index - 1]);
    return { session, events, saw, goals };
  };

  beforeAll(async () => {
    [model, box] = await Promise.all([startFakeModel(), sandbox()]);
    await writeFile(join(box.home, "config.toml"), [
      'model = "gpt-5.5"', 'model_provider = "fake"', "[model_providers.fake]", 'name = "fake"',
      `base_url = "${model.url}/v1"`, 'wire_api = "responses"', "requires_openai_auth = false", "supports_websockets = false",
    ].join("\n"));
    context = { cwd: box.cwd, env: { CODEX_HOME: box.home, OPENAI_API_KEY: "" }, config: { skipPermissions: true } };
  });
  // A goal a failed test left behind would keep going.
  afterEach(async () => {
    await Promise.all([...open].map((session) => session.close()));
    open.clear();
  });
  afterAll(async () => {
    await model?.close();
    await box?.remove();
  });

  /**
   * Set a goal, let its first turn end, and leave the turn Codex starts by
   * itself waiting. An unfinished goal never goes unheld here: the scripted
   * model answers at once, so Codex would start turns as fast as it can.
   */
  const intoOwnTurn = async ({ session, saw }: Awaited<ReturnType<typeof start>>, objective: string, message?: string) => {
    model.holdNext();
    const goal = await session.setGoal(objective, message ? { message } : {});
    expect(goal).toMatchObject({ armed: true, mechanism: "model-tools" });
    await model.waitFor((request) => request.conversation.includes(message ?? objective));
    model.holdNext();
    model.release();
    expect((await goal.turn!.result).status).toBe("completed");
    await saw("turn_start");
    await model.waitFor((request) => request.conversation.includes(objective) && request.conversation.includes("Continue working toward the active thread goal"));
  };
  const markComplete = () => model.callTool("update_goal", { status: "complete" }, "goals");
  const settled = (session: AgentSession, status: string) => vi.waitFor(() => {
    expect({ goal: session.getGoal()?.status, state: session.state }).toEqual({ goal: status, state: "idle" });
  }, { timeout: 15_000 });

  it("sends the goal as a message, reports the turns Codex adds, and ends when the model says so", async () => {
    const chat = await start();
    const { session, events, goals } = chat;
    await intoOwnTurn(chat, "FIRSTGOAL", "HOSTCONTEXT then FIRSTGOAL");
    expect(session.state).not.toBe("idle");
    expect(events.find((event) => event.type === "turn_start")).toMatchObject({ trigger: "resume", turnId: session.controls!.activeTurnId });
    markComplete();
    model.release();
    await settled(session, "met");
    expect(goals()).toEqual(["active", "met"]);
    expect(session.getGoal()).toMatchObject({ objective: "FIRSTGOAL", met: true, startedAt: expect.stringMatching(/^20\d\d-/) });

    // Two turns of Codex's own, each closed after its result.
    const edges = events.flatMap((event) => event.type === "turn_start" || event.type === "result" || event.type === "turn_end" ? [`${event.type} ${event.turnId}`] : []);
    const [first, second] = events.flatMap((event) => event.type === "turn_start" ? [event.turnId] : []);
    expect(edges.slice(1)).toEqual([first, second].flatMap((id) => [`turn_start ${id}`, `result ${id}`, `turn_end ${id}`]));
  }, 60_000);

  it("stops a turn Codex started, and stays stopped until the goal is resumed", async () => {
    const chat = await start();
    const { session, events, saw, goals } = chat;
    await intoOwnTurn(chat, "STOPGOAL");
    expect(await session.pauseGoal()).toEqual({ paused: true });
    await session.interrupt();
    await saw("turn_end");
    const asked = model.requests.length;
    await quiet();
    expect(model.requests.length).toBe(asked);
    await settled(session, "paused");
    expect(events.findLast((event) => event.type === "result")).toMatchObject({ terminalReason: "interrupted" });
    expect(goals()).toEqual(["active", "paused"]);
    const sessionId = session.sessionId!;
    await session.close();

    // Reopening the conversation doesn't start it again.
    const again = await start({ sessionParams: { sessionId } });
    expect(again.session.getGoal()).toMatchObject({ objective: "STOPGOAL", status: "paused" });
    await quiet();
    expect(model.requests.length).toBe(asked);

    markComplete();
    expect(await again.session.resumeGoal()).toEqual({ armed: true, mechanism: "model-tools" });
    await settled(again.session, "met");
  }, 60_000);

  it("answers a message sent right after a stop in a turn of its own, reopened or not", async () => {
    const chat = await start();
    await intoOwnTurn(chat, "NEVERMIND");
    const sessionId = chat.session.sessionId!;
    await chat.session.interrupt();
    model.holdNext();
    const { result } = await chat.session.send("INSTEADFIRST");
    await model.waitFor((request) => request.conversation.includes("INSTEADFIRST"));
    await chat.session.pauseGoal();
    model.release();
    expect(await result).toMatchObject({ status: "completed", summary: expect.stringMatching(/^reply/) });
    await chat.session.resumeGoal();
    await chat.session.close();

    // Codex goes on with the goal as soon as it's reopened. The host clears it,
    // stops that turn and sends what the person wrote, with nothing between.
    model.holdNext();
    const again = await start({ sessionParams: { sessionId } });
    await again.saw("turn_start");
    expect(await again.session.clearGoal()).toEqual({ cleared: true });
    await again.session.interrupt();
    const next = await again.session.send("INSTEADSECOND");
    expect(await next.result).toMatchObject({ status: "completed", summary: expect.stringMatching(/^reply/) });
    expect(model.requests.at(-1)!.conversation).toContain("INSTEADSECOND");
    const asked = model.requests.length;
    await quiet();
    expect(model.requests.length).toBe(asked);
    model.release();
  }, 60_000);

  it("takes a message into a turn Codex started, and answers it there", async () => {
    const chat = await start();
    await intoOwnTurn(chat, "JOINGOAL");
    const { result } = await chat.session.send("BYTHEWAY");
    markComplete();
    model.release();
    expect((await model.waitFor((request) => request.conversation.includes("BYTHEWAY"))).conversation).toContain("JOINGOAL");
    expect((await result).status).toBe("completed");
    await settled(chat.session, "met");
    expect(chat.events.filter((event) => event.type === "turn_start")).toHaveLength(1);
  }, 60_000);

  it("clears a goal, and lets the running turn finish", async () => {
    const chat = await start();
    await intoOwnTurn(chat, "CLEARGOAL");
    expect(await chat.session.clearGoal()).toEqual({ cleared: true });
    model.release();
    await chat.saw("turn_end");
    const asked = model.requests.length;
    await quiet();
    expect(model.requests.length).toBe(asked);
    await settled(chat.session, "cleared");
    expect(chat.goals()).toEqual(["active", "cleared"]);
  }, 60_000);

  it.each([["only recorded", "RECORDED", { enforce: "advisory" as const }], ["judged by the host", "JUDGED", { sentinel: async () => true }]])(
    "stops working toward a goal when one %s takes its place", async (_what, words, options) => {
      const chat = await start();
      await intoOwnTurn(chat, `BEFORE${words}`);
      const goal = await chat.session.setGoal(words, options);
      model.release();
      await goal.turn?.result;
      await chat.saw("turn_end");
      const asked = model.requests.length;
      await quiet();
      expect(model.requests.length).toBe(asked);
      expect(chat.session.getGoal()?.objective).toBe(words);
      expect(chat.goals().slice(0, 3)).toEqual(["active", "cleared", "active"]);
    }, 60_000);

  it("lets a turn Codex started finish before draining, and starts no other", async () => {
    const chat = await start();
    await intoOwnTurn(chat, "DRAINGOAL");
    const drained = chat.session.drain();
    model.holdNext();
    model.release();
    await drained;
    expect(chat.events.findLast((event) => event.type === "turn_end")).toBeDefined();
    expect(chat.session.state).toBe("closed");
  }, 60_000);

  it("in Persistent mode, reports waiting and what it says mid-turn, and a message wakes it", async () => {
    const chat = await start({ config: { skipPermissions: true, model: "gpt-6.3-astra", effort: "persistent" } });
    const { session, events } = chat;
    const texts = (delivery?: "async") => events.flatMap((event) => event.type === "assistant" && event.delivery === delivery ? [event.text] : []);
    model.callTool("send_message_to_user_async", { message: "MIDTURNNOTE" }, "functions");
    model.callTool("request_user_input_async", { questions: [{ title: "Which one?", options: ["This", "That"] }] }, "functions");
    model.callTool("sleep", { duration_ms: 600_000 }, "clock");
    const working = await session.send("WATCHTHIS");
    await vi.waitFor(() => expect(events.find((event) => event.type === "tool_call" && event.name === "sleep")).toMatchObject({ input: { duration_ms: 600_000 } }), { timeout: 10_000 });
    expect(texts("async")).toEqual(["MIDTURNNOTE", "Which one?\n- This\n- That"]);
    expect(session.state).not.toBe("idle");

    const answered = await session.send("PICKTHAT");
    expect((await working.result).status).toBe("completed");
    expect((await answered.result).summary).toMatch(/^reply/);
    expect(model.requests.at(-1)!.conversation).toContain("PICKTHAT");
    expect(events.filter((event) => event.type === "result")).toHaveLength(1);
    expect(events.some((event) => event.type === "tool_result" && event.toolName === "sleep")).toBe(true);
    expect(session.state).toBe("idle");
  }, 60_000);
});
