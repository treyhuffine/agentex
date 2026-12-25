import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getProvider, type AgentSession, type SessionContext, type StreamEvent } from "../../../src/index.js";
import { installed, sandbox, startFakeModel, type FakeModel } from "../../fixtures/fake-model.js";

const claude = getProvider("claude");

describe.skipIf(!installed("claude"))("real Claude Code goals", () => {
  let model: FakeModel;
  let box: Awaited<ReturnType<typeof sandbox>>;
  let context: SessionContext;
  const open = new Set<AgentSession>();
  const start = async (extra: Partial<SessionContext> = {}) => {
    const events: StreamEvent[] = [];
    const session = await claude.createSession!({ ...context, ...extra, onEvent: (event) => { events.push(event); } });
    open.add(session);
    const goals = () => events.flatMap((event) => event.type === "goal_status" ? [event.status] : []).filter((status, index, all) => status !== all[index - 1]);
    const said = () => events.flatMap((event) => event.type === "assistant" ? [event.text] : []);
    const count = (type: StreamEvent["type"]) => events.filter((event) => event.type === type).length;
    return { session, events, goals, said, count };
  };
  const reaches = (session: AgentSession, status: string) => vi.waitFor(() => expect(session.getGoal()?.status).toBe(status), { timeout: 10_000 });
  const asked = (prompt: string) => model.waitFor((request) => request.body["stream"] === true && request.conversation.includes(prompt));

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
  afterEach(async () => {
    await Promise.all([...open].map((session) => session.close()));
    open.clear();
  });
  afterAll(async () => {
    await model?.close();
    await box?.remove();
  });

  it("keeps one turn open until the judge agrees, and says what the judge said", async () => {
    const { session, events, goals, said, count } = await start();
    model.judgeGoal({ ok: false, reason: "the second is missing" }, { ok: true, reason: "both are there" });
    const objective = "Two things:\n- FIRSTTHING\n- SECONDTHING";
    const { armed, mechanism, turn } = await session.setGoal(objective);
    expect({ armed, mechanism }).toEqual({ armed: true, mechanism: "sentinel" });
    expect((await turn!.result).status).toBe("completed");
    await reaches(session, "met");
    expect(session.getGoal()).toMatchObject({ objective, met: true, reason: "both are there", iterations: 2 });
    expect(goals()).toEqual(["active", "met"]);
    expect(events.find((event) => event.type === "goal_status" && event.reason === "the second is missing")).toMatchObject({ status: "active" });
    expect({ starts: count("turn_start"), results: count("result"), ends: count("turn_end") }).toEqual({ starts: 1, results: 1, ends: 1 });
    // The CLI's own "Goal set: ..." isn't something the agent said.
    expect(said()).toHaveLength(2);
    expect(said().join()).not.toContain("Goal set");
  }, 40_000);

  it("pauses during a turn, stays quiet, and resumes", async () => {
    const { session, events, goals, said, count } = await start();
    model.judgeGoal({ ok: false, reason: "not yet" });
    const { turn } = await session.setGoal("HOLD the pausing goal");
    await asked("HOLD the pausing goal");
    await vi.waitFor(() => expect(goals()).toEqual(["active"]), { timeout: 5_000 });
    expect(await session.pauseGoal()).toEqual({ paused: true });
    await session.interrupt();
    expect((await turn!.result).status).toBe("aborted");
    // An ordinary message afterwards is just that.
    const { result } = await session.send("PLAINMESSAGE");
    expect((await result).status).toBe("completed");
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect({ goal: session.getGoal()?.status, state: session.state }).toEqual({ goal: "paused", state: "idle" });
    expect(goals()).toEqual(["active", "paused"]);
    expect(said().join()).not.toContain("Goal cleared");
    // The command that took the goal away isn't a turn anyone asked for.
    expect({ starts: count("turn_start"), results: count("result"), ends: count("turn_end") }).toEqual({ starts: 2, results: 2, ends: 2 });

    model.judgeGoal({ ok: true, reason: "done now" });
    const resumed = await session.resumeGoal();
    expect(resumed.armed).toBe(true);
    expect((await resumed.turn!.result).status).toBe("completed");
    await reaches(session, "met");
    expect(goals()).toEqual(["active", "paused", "active", "met"]);
    expect(events.at(-1)).toMatchObject({ type: "goal_status", status: "met" });
  }, 40_000);

  it("resumes right after a pause, before the pause is on record", async () => {
    const { session, goals } = await start();
    model.judgeGoal({ ok: false, reason: "not yet" }, { ok: true, reason: "yes" });
    const { turn } = await session.setGoal("HOLD the hasty goal");
    await asked("HOLD the hasty goal");
    await session.pauseGoal();
    await session.interrupt();
    const resumed = await session.resumeGoal();
    await turn!.result;
    await resumed.turn!.result;
    await reaches(session, "met");
    expect(goals()).not.toContain("cleared");
  }, 40_000);

  it("clears a goal, and a new one starts clean", async () => {
    const { session, goals } = await start();
    model.judgeGoal({ ok: false, reason: "not yet" });
    const { turn } = await session.setGoal("HOLD the first goal");
    await asked("HOLD the first goal");
    expect(await session.clearGoal()).toEqual({ cleared: true });
    await session.interrupt();
    await turn!.result;
    model.judgeGoal({ ok: true, reason: "yes" });
    await (await session.setGoal("the next goal")).turn!.result;
    await reaches(session, "met");
    expect(session.getGoal()).toMatchObject({ objective: "the next goal" });
    expect(goals().slice(-3)).toEqual(["cleared", "active", "met"]);
  }, 40_000);

  it("replaces a goal during its turn, without waiting for the old one to be met", async () => {
    const { session, goals, events } = await start();
    model.holdNext();
    const { turn } = await session.setGoal("REPLACED goal");
    await asked("REPLACED goal");
    model.judgeGoal({ ok: true, reason: "the new one is met" });
    const next = await session.setGoal("the goal that replaced it");
    model.release();
    expect((await turn!.result).status).toBe("completed");
    expect((await next.turn!.result).status).toBe("completed");
    await reaches(session, "met");
    expect(session.getGoal()).toMatchObject({ objective: "the goal that replaced it", reason: "the new one is met" });
    expect(goals()).toEqual(["cleared", "active", "met"]);
    expect(events.filter((event) => event.type === "goal_status" && event.objective === "REPLACED goal")).toHaveLength(1);
  }, 40_000);

  it("ends a goal the judge calls impossible", async () => {
    const { session, goals } = await start();
    model.judgeGoal({ ok: false, impossible: true, reason: "there is no zebra" });
    await (await session.setGoal("find the zebra")).turn!.result;
    await reaches(session, "blocked");
    expect(session.getGoal()).toMatchObject({ blockedReason: "impossible", reason: "there is no zebra" });
    expect(goals()).toEqual(["active", "blocked"]);
  }, 40_000);

  it("follows a goal set in a conversation with goals behind it, and finds it again on reopening", async () => {
    const first = await start();
    model.judgeGoal({ ok: true, reason: "yes" });
    await (await first.session.setGoal("an earlier goal")).turn!.result;
    await reaches(first.session, "met");
    const sessionId = first.session.sessionId!;
    await first.session.close();

    const second = await start({ sessionParams: { sessionId } });
    expect(second.session.getGoal()).toBeNull();
    model.judgeGoal({ ok: false, reason: "not yet" });
    const { turn } = await second.session.setGoal("HOLD a later goal");
    await asked("HOLD a later goal");
    await second.session.interrupt();
    await turn!.result;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(second.goals()).toEqual(["active"]);
    await second.session.close();

    const third = await start({ sessionParams: { sessionId } });
    expect(third.session.getGoal()).toMatchObject({ objective: "HOLD a later goal", status: "active" });
  }, 40_000);

  it("says why Claude would not take a goal", async () => {
    await writeFile(join(box.home, "settings.json"), JSON.stringify({ disableAllHooks: true }));
    try {
      const { session, said, goals } = await start();
      await (await session.setGoal("a goal nobody can check")).turn!.result;
      expect(session.getGoal()).toMatchObject({ status: "blocked", blockedReason: "refused", errorMessage: expect.stringContaining("hooks") });
      expect(goals()).toEqual(["blocked"]);
      expect(said().join()).toContain("hooks");
    } finally {
      await writeFile(join(box.home, "settings.json"), "{}");
    }
  }, 40_000);
});
