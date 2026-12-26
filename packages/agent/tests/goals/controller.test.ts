import { describe, it, expect } from "vitest";
import type { GoalCapability, GoalControllerDeps, SendHandle, SessionMessage, StreamEvent, TurnResult } from "../../src/index.js";
import { GoalController } from "../../src/index.js";

type GoalEvent = Extract<StreamEvent, { type: "goal_status" }>;

function completedTurn(summary = "did work"): TurnResult {
  return { summary, costUsd: null, status: "completed", errorCode: null, errorMessage: null };
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

function parserGoalEvent(over: Partial<GoalEvent>): GoalEvent {
  return {
    type: "goal_status",
    objective: "g",
    status: "met",
    met: true,
    enforced: true,
    source: "sentinel",
    timestamp: "2026-06-25T00:00:00.000Z",
    providerType: "test",
    sessionId: "s",
    messageId: null,
    eventId: null,
    turnId: null,
    parentToolCallId: null,
    raw: {},
    ...over,
  };
}

interface HarnessOpts extends Pick<GoalControllerDeps, "armNative" | "clearNative" | "pauseNative" | "capability"> {
  /** Reject every send with this. */
  sendError?: Error;
}

function makeHarness(opts: HarnessOpts = {}) {
  const events: GoalEvent[] = [];
  const sends: (string | SessionMessage)[] = [];
  const controller = new GoalController({
    providerType: "test",
    ...(opts.capability ? { capability: opts.capability } : {}),
    getSessionId: () => "sess-1",
    send: (m): Promise<SendHandle> => {
      if (opts.sendError) return Promise.reject(opts.sendError);
      sends.push(m);
      // result never resolves on its own — tests drive onTurnSettled manually.
      return Promise.resolve({ uuid: "u", result: new Promise<TurnResult>(() => {}) });
    },
    dispatch: (ev: StreamEvent) => {
      if (ev.type === "goal_status") events.push(ev);
    },
    ...(opts.armNative ? { armNative: opts.armNative } : {}),
    ...(opts.clearNative ? { clearNative: opts.clearNative } : {}),
    ...(opts.pauseNative ? { pauseNative: opts.pauseNative } : {}),
  });
  return { controller, events, sends };
}

const SENTINEL_CAP: GoalCapability = {
  mechanism: "sentinel",
  enforced: true,
  statuses: ["active", "met", "cleared"],
  clears: "both",
  telemetry: false,
};
const MODELTOOLS_CAP: GoalCapability = {
  mechanism: "model-tools",
  enforced: false,
  statuses: ["active", "paused", "met", "blocked", "cleared"],
  clears: "manual",
  telemetry: true,
};

describe("GoalController", () => {
  describe("validation", () => {
    it("rejects an over-long objective with RangeError", async () => {
      const { controller } = makeHarness();
      await expect(controller.setGoal("x".repeat(4001))).rejects.toBeInstanceOf(RangeError);
    });
    it("rejects an empty objective", async () => {
      const { controller } = makeHarness();
      await expect(controller.setGoal("   ")).rejects.toThrow();
    });
  });

  describe("emulation (no native support)", () => {
    it("arms, emits active, and kicks off the first turn with the objective", async () => {
      const { controller, events, sends } = makeHarness();
      const res = await controller.setGoal("make tests pass", { sentinel: () => false });
      expect(res).toMatchObject({ armed: true, mechanism: "emulated", turn: { uuid: "u" } });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ status: "active", enforced: true, source: "agentex", objective: "make tests pass" });
      expect(sends).toEqual(["make tests pass"]); // kickoff
      expect(controller.getGoal()?.status).toBe("active");
    });

    it("drives continuation turns until the sentinel reports met", async () => {
      const { controller, events, sends } = makeHarness();
      let calls = 0;
      await controller.setGoal("goal", { sentinel: () => ++calls >= 3 });
      expect(sends).toEqual(["goal"]);

      await controller.onTurnSettled(completedTurn()); // call#1 not met → nudge
      expect(sends).toHaveLength(2);
      expect(controller.getGoal()?.status).toBe("active");

      await controller.onTurnSettled(completedTurn()); // call#2 not met → nudge
      expect(sends).toHaveLength(3);

      await controller.onTurnSettled(completedTurn()); // call#3 met → done, no new send
      expect(sends).toHaveLength(3);
      expect(controller.getGoal()?.status).toBe("met");
      expect(controller.getGoal()?.met).toBe(true);
      expect(events.at(-1)).toMatchObject({ status: "met", source: "sentinel" });
    });

    it("uses a custom nudge from the sentinel verdict", async () => {
      const { controller, sends } = makeHarness();
      await controller.setGoal("goal", { sentinel: () => ({ met: false, nudge: "keep going PLEASE" }) });
      await controller.onTurnSettled(completedTurn());
      expect(sends[1]).toBe("keep going PLEASE");
    });

    it("blocks with max_iterations after the cap", async () => {
      const { controller, events } = makeHarness();
      await controller.setGoal("goal", { sentinel: () => false, maxIterations: 2 });
      await controller.onTurnSettled(completedTurn()); // iter 1
      expect(controller.getGoal()?.status).toBe("active");
      await controller.onTurnSettled(completedTurn()); // iter 2 → cap
      expect(controller.getGoal()).toMatchObject({ status: "blocked", blockedReason: "max_iterations", source: "agentex" });
      expect(events.at(-1)).toMatchObject({ status: "blocked", blockedReason: "max_iterations" });
    });

    it("turns a rejected sentinel into a terminal blocked state", async () => {
      const { controller, events } = makeHarness();
      await controller.setGoal("goal", {
        sentinel: async () => { throw new Error("assessment unavailable"); },
      });

      await expect(controller.onTurnSettled(completedTurn())).resolves.toBeUndefined();
      expect(controller.getGoal()).toMatchObject({
        status: "blocked",
        blockedReason: "sentinel_error",
        errorMessage: "assessment unavailable",
      });
      expect(events.at(-1)).toMatchObject({
        status: "blocked",
        blockedReason: "sentinel_error",
        errorMessage: "assessment unavailable",
      });
    });

    it("stops driving once the goal is cleared mid-loop", async () => {
      const { controller, sends } = makeHarness();
      await controller.setGoal("goal", { sentinel: () => false });
      const before = sends.length;
      await controller.clearGoal();
      await controller.onTurnSettled(completedTurn()); // no-op now
      expect(sends.length).toBe(before);
      expect(controller.getGoal()?.status).toBe("cleared");
    });
  });

  describe("native passthrough", () => {
    it("arms natively, sets optimistic state, emits no synthetic event", async () => {
      const { controller, events, sends } = makeHarness({ capability: SENTINEL_CAP, armNative: async () => true });
      const res = await controller.setGoal("native goal");
      expect(res).toEqual({ armed: true, mechanism: "sentinel" });
      expect(sends).toEqual([]); // armNative handled it; no emulation kickoff
      expect(events).toEqual([]); // parser is the emitter in native mode
      expect(controller.getGoal()).toMatchObject({ status: "active", objective: "native goal" });
    });

    it("reports mechanism model-tools for an advisory native provider", async () => {
      const { controller } = makeHarness({ capability: MODELTOOLS_CAP, armNative: async () => true });
      const res = await controller.setGoal("g");
      expect(res.mechanism).toBe("model-tools");
    });

    it("adopts parser-emitted goal_status via observe", async () => {
      const { controller } = makeHarness({ capability: SENTINEL_CAP, armNative: async () => true });
      await controller.setGoal("g");
      controller.observe(parserGoalEvent({ status: "met", met: true }));
      expect(controller.getGoal()).toMatchObject({ status: "met", met: true });
      // does not run the emulation loop
      const { controller: c2 } = makeHarness({ capability: SENTINEL_CAP, armNative: async () => true });
      await c2.setGoal("g");
      await c2.onTurnSettled(completedTurn()); // native → no-op
      expect(c2.getGoal()?.status).toBe("active");
    });

    it("falls back to emulation when native arm fails", async () => {
      const { controller, sends } = makeHarness({ capability: SENTINEL_CAP, armNative: async () => false });
      const res = await controller.setGoal("g", {});
      expect(res.mechanism).toBe("emulated");
      expect(sends).toEqual(["g"]); // emulation kickoff
    });

    it("a custom sentinel forces emulation even when native is available", async () => {
      const { controller, sends } = makeHarness({ capability: SENTINEL_CAP, armNative: async () => true });
      const res = await controller.setGoal("g", { sentinel: () => true });
      expect(res.mechanism).toBe("emulated");
      expect(sends).toEqual(["g"]);
    });

    it("native clear calls clearNative and does not double-dispatch", async () => {
      let clearCalls = 0;
      const { controller, events } = makeHarness({
        capability: SENTINEL_CAP,
        armNative: async () => true,
        clearNative: async () => { clearCalls++; },
      });
      await controller.setGoal("g");
      const r = await controller.clearGoal();
      expect(r.cleared).toBe(true);
      expect(clearCalls).toBe(1);
      expect(controller.getGoal()?.status).toBe("cleared");
      expect(events).toEqual([]); // native: parser emits the cleared event, not us
    });

    it("native clearGoal({reason:'blocked'}) emits synthetic blocked and survives a trailing cleared", async () => {
      let clearReason: string | undefined;
      const { controller, events } = makeHarness({
        capability: MODELTOOLS_CAP,
        armNative: async () => true,
        clearNative: async (r) => { clearReason = r; },
      });
      await controller.setGoal("g");
      await controller.clearGoal({ reason: "blocked" });
      expect(clearReason).toBe("blocked");
      expect(controller.getGoal()).toMatchObject({ status: "blocked", blockedReason: "needs_input" });
      expect(events.at(-1)).toMatchObject({ status: "blocked" }); // host sees blocked
      // The provider's own clear notification (cleared) must not downgrade it.
      controller.observe(parserGoalEvent({ status: "cleared", met: false }));
      expect(controller.getGoal()?.status).toBe("blocked");
    });
  });

  describe("advisory", () => {
    it("records the goal without a kickoff turn or loop", async () => {
      const { controller, events, sends } = makeHarness();
      const res = await controller.setGoal("g", { enforce: "advisory" });
      expect(res.armed).toBe(true);
      expect(sends).toEqual([]);
      expect(events[0]).toMatchObject({ status: "active", enforced: false, source: "host" });
      await controller.onTurnSettled(completedTurn()); // advisory → no driving
      expect(sends).toEqual([]);
    });

    it("doesn't tell a native provider, which would start working on it", async () => {
      let asked = 0;
      const { controller, events } = makeHarness({ capability: MODELTOOLS_CAP, armNative: async () => { asked++; return true; } });
      expect(await controller.setGoal("g", { enforce: "advisory" })).toEqual({ armed: true, mechanism: "model-tools" });
      expect(asked).toBe(0);
      expect(events).toMatchObject([{ status: "active", enforced: false, source: "host" }]);
    });
  });

  describe("the turn that starts the work", () => {
    it("sends the host's message instead of the objective, and hands back its turn", async () => {
      const { controller, sends } = makeHarness();
      const message: SessionMessage = { content: [{ type: "text", text: "context, then the goal" }] };
      const { turn } = await controller.setGoal("the goal", { sentinel: () => false, message });
      expect(sends).toEqual([message]);
      expect(turn).toMatchObject({ uuid: "u" });
    });

    it("gives a native provider the message, and returns the turn it sent", async () => {
      const turn: SendHandle = { uuid: "native", result: new Promise(() => {}) };
      const seen: unknown[] = [];
      const { controller, sends } = makeHarness({ capability: MODELTOOLS_CAP, armNative: async (...args) => { seen.push(args); return { armed: true, turn }; } });
      expect(await controller.setGoal("g", { message: "m" })).toEqual({ armed: true, mechanism: "model-tools", turn });
      expect(seen).toEqual([["g", "m"]]);
      expect(sends).toEqual([]);
    });

    it("doesn't say it twice when the provider took the message but not the goal", async () => {
      const turn: SendHandle = { uuid: "sent", result: new Promise(() => {}) };
      const { controller, sends } = makeHarness({ capability: MODELTOOLS_CAP, armNative: async () => ({ armed: false, turn }) });
      expect(await controller.setGoal("g")).toEqual({ armed: true, mechanism: "emulated", turn });
      expect(sends).toEqual([]);
    });

    it("sets no goal when the message can't be sent", async () => {
      const { controller, events } = makeHarness({ sendError: new Error("Session is closed") });
      await expect(controller.setGoal("g")).rejects.toThrow("Session is closed");
      expect(events.map((event) => event.status)).toEqual(["active", "cleared"]);
      expect(controller.isTracking()).toBe(false);
    });
  });

  describe("pause and resume", () => {
    it("does nothing without an active goal", async () => {
      const { controller, events } = makeHarness();
      expect(await controller.pauseGoal()).toEqual({ paused: false });
      expect((await controller.resumeGoal()).armed).toBe(false);
      expect(events).toEqual([]);
    });

    it("emulated: stops the loop, then carries on with the same judge", async () => {
      const { controller, events, sends } = makeHarness();
      let checks = 0;
      await controller.setGoal("g", { sentinel: () => { checks++; return false; } });
      expect(await controller.pauseGoal()).toEqual({ paused: true });
      controller.notifyInterrupted();
      await controller.onTurnSettled(completedTurn());
      await controller.onTurnSettled(completedTurn());
      expect({ sends: sends.length, checks }).toEqual({ sends: 1, checks: 0 });

      expect(await controller.resumeGoal()).toMatchObject({ armed: true, mechanism: "emulated", turn: { uuid: "u" } });
      expect(sends).toEqual(["g", "g"]);
      await controller.onTurnSettled(completedTurn());
      expect({ sends: sends.length, checks }).toEqual({ sends: 3, checks: 1 });
      expect(events.map((event) => event.status)).toEqual(["active", "paused", "active"]);
    });

    it("emulated: a goal that ran out of rounds gets them again", async () => {
      const { controller } = makeHarness();
      await controller.setGoal("g", { sentinel: () => false, maxIterations: 1 });
      await controller.onTurnSettled(completedTurn());
      expect(controller.getGoal()?.status).toBe("blocked");
      expect((await controller.resumeGoal()).armed).toBe(true);
      expect(controller.getGoal()).toMatchObject({ status: "active" });
      expect(controller.getGoal()?.blockedReason).toBeUndefined();
    });

    it("provider: asks it, and leaves the reporting to it", async () => {
      const calls: string[] = [];
      const { controller, events, sends } = makeHarness({
        capability: MODELTOOLS_CAP, armNative: async () => true,
        pauseNative: { kind: "provider", pause: async () => { calls.push("pause"); return true; }, resume: async () => { calls.push("resume"); return true; } },
      });
      await controller.setGoal("g");
      expect(await controller.pauseGoal()).toEqual({ paused: true });
      expect(controller.getGoal()?.status).toBe("paused");
      expect(await controller.resumeGoal()).toEqual({ armed: true, mechanism: "model-tools" });
      expect(controller.getGoal()?.status).toBe("active");
      expect({ calls, events, sends }).toEqual({ calls: ["pause", "resume"], events: [], sends: [] });
    });

    it("provider: a refused pause leaves the goal running", async () => {
      const { controller } = makeHarness({
        capability: MODELTOOLS_CAP, armNative: async () => true,
        pauseNative: { kind: "provider", pause: async () => false, resume: async () => true },
      });
      await controller.setGoal("g");
      expect(await controller.pauseGoal()).toEqual({ paused: false });
      expect(controller.getGoal()?.status).toBe("active");
    });

    it("provider: a goal it no longer has is set again", async () => {
      let armed = 0;
      const { controller } = makeHarness({
        capability: MODELTOOLS_CAP, armNative: async () => { armed++; return true; },
        pauseNative: { kind: "provider", pause: async () => true, resume: async () => false },
      });
      await controller.setGoal("g");
      await controller.pauseGoal();
      expect((await controller.resumeGoal()).armed).toBe(true);
      expect(armed).toBe(2);
    });

    it("provider: a goal read back on reopening can be paused and cleared there", async () => {
      const calls: string[] = [];
      const open = () => makeHarness({
        capability: MODELTOOLS_CAP, armNative: async () => true, clearNative: async () => { calls.push("clear"); },
        pauseNative: { kind: "provider", pause: async () => { calls.push("pause"); return true; }, resume: async () => true },
      }).controller;
      const state = { objective: "g", status: "active", met: false, enforced: false, source: "model", updatedAt: "2026-06-25T00:00:00.000Z" } as const;
      const [first, second] = [open(), open()];
      first.hydrate(state);
      second.hydrate(state);
      expect(await first.pauseGoal()).toEqual({ paused: true });
      expect(await second.clearGoal()).toEqual({ cleared: true });
      expect(calls).toEqual(["pause", "clear"]);
    });

    const held = () => {
      const calls: string[] = [];
      const harness = makeHarness({
        capability: SENTINEL_CAP,
        armNative: async (objective) => { calls.push(`arm ${objective}`); return true; },
        clearNative: async () => { calls.push("clear"); return false; },
        pauseNative: { kind: "held", pause: async () => { calls.push("drop"); return true; } },
      });
      return { ...harness, calls };
    };

    it("held: the provider drops it, and the goal waits here", async () => {
      const { controller, events, calls } = held();
      await controller.setGoal("g");
      expect(await controller.pauseGoal()).toEqual({ paused: true });
      // What the provider says about having it, and dropping it, is not news to the host.
      expect(controller.observe(parserGoalEvent({ status: "active", met: false }))).toBe(false);
      expect(controller.observe(parserGoalEvent({ status: "cleared", met: false }))).toBe(false);
      expect(controller.getGoal()?.status).toBe("paused");
      expect((await controller.resumeGoal()).armed).toBe(true);
      expect(calls).toEqual(["arm g", "drop", "arm g"]);
      expect(events.map((event) => event.status)).toEqual(["paused"]);
    });

    it("held: clearing it asks the provider for nothing", async () => {
      const { controller, events, calls } = held();
      await controller.setGoal("g");
      await controller.pauseGoal();
      expect(await controller.clearGoal()).toEqual({ cleared: true });
      expect(calls).toEqual(["arm g", "drop"]);
      expect(events.map((event) => event.status)).toEqual(["paused", "cleared"]);
    });

    it("held: a goal met just before the pause is met", async () => {
      const { controller } = held();
      await controller.setGoal("g");
      await controller.pauseGoal();
      expect(controller.observe(parserGoalEvent({ status: "met", met: true }))).toBe(true);
      expect(controller.getGoal()?.status).toBe("met");
      expect((await controller.resumeGoal()).armed).toBe(false);
    });
  });

  it("a late record doesn't bring a cleared goal back, for the host either", async () => {
    const { controller } = makeHarness({ capability: SENTINEL_CAP, armNative: async () => true, clearNative: async () => false });
    await controller.setGoal("g");
    await controller.clearGoal();
    expect(controller.observe(parserGoalEvent({ status: "active", met: false }))).toBe(false);
    expect(controller.getGoal()?.status).toBe("cleared");
  });

  it("a goal with the same words that began later is another goal", async () => {
    const { controller } = makeHarness({ capability: MODELTOOLS_CAP, armNative: async () => true });
    await controller.setGoal("g");
    const [first, second] = ["2026-06-25T00:00:00.000Z", "2026-06-25T01:00:00.000Z"];
    controller.observe(parserGoalEvent({ status: "met", met: true, startedAt: first }));
    expect(controller.observe(parserGoalEvent({ status: "active", met: false, startedAt: first }))).toBe(false);
    expect(controller.observe(parserGoalEvent({ status: "active", met: false, startedAt: second }))).toBe(true);
    expect(controller.getGoal()).toMatchObject({ status: "active", startedAt: second });
  });

  it("the end of an earlier goal doesn't end the one after it", async () => {
    const { controller } = makeHarness({ capability: SENTINEL_CAP, armNative: async () => true });
    await controller.setGoal("second");
    expect(controller.observe(parserGoalEvent({ objective: "first", status: "met", met: true }))).toBe(false);
    expect(controller.getGoal()).toMatchObject({ objective: "second", status: "active" });
  });

  it("a goal the provider refused is blocked, with its words", async () => {
    const { controller, events } = makeHarness({ capability: SENTINEL_CAP, armNative: async () => true });
    await controller.setGoal("g");
    controller.refuseGoal("/goal can't run while hooks are restricted");
    expect(events).toMatchObject([{ status: "blocked", blockedReason: "refused", errorMessage: "/goal can't run while hooks are restricted" }]);
  });

  describe("observe (native state tracking)", () => {
    it("isTracking reflects a non-terminal active goal", async () => {
      const { controller } = makeHarness({ capability: SENTINEL_CAP, armNative: async () => true });
      expect(controller.isTracking()).toBe(false);
      await controller.setGoal("g");
      expect(controller.isTracking()).toBe(true);
      controller.observe(parserGoalEvent({ status: "met", met: true }));
      expect(controller.isTracking()).toBe(false); // terminal
    });

    it("preserves the objective when a terminal event omits it (cleared with no objective)", async () => {
      const { controller } = makeHarness({ capability: SENTINEL_CAP, armNative: async () => true });
      await controller.setGoal("keep this objective");
      controller.observe(parserGoalEvent({ status: "cleared", met: false, objective: "" }));
      expect(controller.getGoal()).toMatchObject({ status: "cleared", objective: "keep this objective" });
    });

    it("ignores stale same-goal events once terminal — a late `active` can't resurrect a met goal", async () => {
      const { controller } = makeHarness({ capability: SENTINEL_CAP, armNative: async () => true });
      await controller.setGoal("g");
      controller.observe(parserGoalEvent({ status: "met", met: true, objective: "g" }));
      expect(controller.getGoal()?.status).toBe("met");
      controller.observe(parserGoalEvent({ status: "active", met: false, objective: "g" })); // stale, same goal
      expect(controller.getGoal()?.status).toBe("met");
    });

    it("accepts a genuinely new goal (different objective) after a terminal one", async () => {
      const { controller } = makeHarness({ capability: MODELTOOLS_CAP, armNative: async () => true });
      await controller.setGoal("first goal");
      controller.observe(parserGoalEvent({ status: "met", met: true, objective: "first goal" }));
      expect(controller.getGoal()?.status).toBe("met");
      // the model started a NEW goal → active with a different objective
      controller.observe(parserGoalEvent({ status: "active", met: false, objective: "second goal" }));
      expect(controller.getGoal()).toMatchObject({ status: "active", objective: "second goal" });
    });
  });

  describe("interrupt & non-completed turns (loop control)", () => {
    it("notifyInterrupted pauses the loop for exactly one settle", async () => {
      const { controller, sends } = makeHarness();
      await controller.setGoal("g", { sentinel: () => false });
      expect(sends).toEqual(["g"]); // kickoff
      controller.notifyInterrupted();
      await controller.onTurnSettled(completedTurn()); // suspended → no nudge
      expect(sends).toHaveLength(1);
      await controller.onTurnSettled(completedTurn()); // resumes
      expect(sends).toHaveLength(2);
    });

    it("does not advance the loop on an aborted/timeout turn", async () => {
      const { controller, sends } = makeHarness();
      await controller.setGoal("g", { sentinel: () => false });
      await controller.onTurnSettled({ summary: null, costUsd: null, status: "aborted", errorCode: "aborted", errorMessage: null });
      expect(sends).toHaveLength(1);
      await controller.onTurnSettled({ summary: null, costUsd: null, status: "timeout", errorCode: "timeout", errorMessage: null });
      expect(sends).toHaveLength(1);
      await controller.onTurnSettled(completedTurn()); // a real completion advances
      expect(sends).toHaveLength(2);
    });
  });

  describe("clear & replace", () => {
    it("clearGoal on an active emulated goal emits cleared", async () => {
      const { controller, events } = makeHarness();
      await controller.setGoal("g", { sentinel: () => false });
      const r = await controller.clearGoal();
      expect(r.cleared).toBe(true);
      expect(controller.getGoal()?.status).toBe("cleared");
      expect(events.at(-1)).toMatchObject({ status: "cleared", source: "host" });
    });

    it("clearGoal with reason blocked emits blocked", async () => {
      const { controller } = makeHarness();
      await controller.setGoal("g", { sentinel: () => false });
      await controller.clearGoal({ reason: "blocked" });
      expect(controller.getGoal()).toMatchObject({ status: "blocked", blockedReason: "needs_input" });
    });

    it("clearGoal with no active goal returns {cleared:false}", async () => {
      const { controller } = makeHarness();
      expect(await controller.clearGoal()).toEqual({ cleared: false });
    });

    it("setGoal replaces an active goal (cleared old, active new)", async () => {
      const { controller, events } = makeHarness();
      await controller.setGoal("first", { sentinel: () => false });
      events.length = 0;
      await controller.setGoal("second", { sentinel: () => false });
      expect(events[0]).toMatchObject({ status: "cleared", objective: "first" });
      expect(events[1]).toMatchObject({ status: "active", objective: "second" });
      expect(controller.getGoal()?.objective).toBe("second");
    });

    it("takes a held provider's goal away before setting the next, and drops what is said about it later", async () => {
      const calls: string[] = [];
      const { controller, events } = makeHarness({
        capability: SENTINEL_CAP, armNative: async (objective) => { calls.push(objective); return true; },
        pauseNative: { kind: "held", pause: async () => { calls.push("take away"); return true; } },
      });
      await controller.setGoal("first");
      await controller.setGoal("second");
      expect(calls).toEqual(["first", "take away", "second"]);
      expect(events).toEqual([expect.objectContaining({ status: "cleared", objective: "first" })]);
      expect(controller.observe({ ...events[0]!, status: "active" })).toBe(false);
      expect(controller.getGoal()).toMatchObject({ status: "active", objective: "second" });
    });
  });

  it("sets nothing when a held provider can't be reached to take the old goal", async () => {
    const calls: string[] = [];
    const { controller, sends } = makeHarness({
      capability: SENTINEL_CAP, armNative: async (objective) => { calls.push(objective); return true; },
      pauseNative: { kind: "held", pause: async () => { throw new Error("Session is closed"); } },
    });
    await controller.setGoal("first");
    await expect(controller.setGoal("second", { sentinel: async () => true })).rejects.toThrow("Session is closed");
    expect({ calls, sends }).toEqual({ calls: ["first"], sends: [] });
  });

  describe("a provider that keeps the goal itself", () => {
    /** Codex: says a goal is cleared without naming it, after it answers. */
    const keeper = (clear: () => Promise<void> = async () => {}) => {
      const calls: string[] = [];
      const harness = makeHarness({
        capability: MODELTOOLS_CAP,
        armNative: async (objective) => { calls.push(`set ${objective}`); return true; },
        clearNative: async () => { calls.push("clear"); await clear(); },
        pauseNative: { kind: "provider", pause: async () => true, resume: async () => true },
      });
      const unnamed = parserGoalEvent({ objective: "", status: "cleared", met: false });
      return { ...harness, calls, unnamed };
    };

    it("keeps the goal when the clear isn't confirmed, and clears it when asked again", async () => {
      let answers = false;
      const { controller, events, calls } = keeper(async () => { if (!answers) throw new Error("timed out"); });
      await controller.setGoal("g");
      expect(await controller.clearGoal()).toEqual({ cleared: false });
      expect(await controller.clearGoal({ reason: "blocked" })).toEqual({ cleared: false });
      expect(controller.getGoal()).toMatchObject({ objective: "g", status: "active" });
      expect(events).toEqual([]);
      answers = true;
      expect(await controller.clearGoal()).toEqual({ cleared: true });
      expect(calls).toEqual(["set g", "clear", "clear", "clear"]);
    });

    it("counts a goal as cleared when the provider said so and only its answer was lost", async () => {
      const chat = keeper(async () => { chat.controller.observe(chat.unnamed); throw new Error("timed out"); });
      await chat.controller.setGoal("g");
      expect(await chat.controller.clearGoal()).toEqual({ cleared: true });
    });

    it.each([
      ["a goal that is only recorded", { enforce: "advisory" as const }],
      ["a goal with its own judge", { sentinel: async () => true }],
      ["another of its own", {}],
    ])("takes the old goal away before %s", async (_what, options) => {
      const { controller, events, calls, unnamed } = keeper();
      await controller.setGoal("old");
      await controller.setGoal("new", options);
      expect(calls.slice(0, 2)).toEqual(["set old", "clear"]);
      expect(events[0]).toMatchObject({ objective: "old", status: "cleared" });
      // Its own word on that comes late, and names no goal.
      expect(controller.observe(unnamed)).toBe(false);
      expect(controller.getGoal()).toMatchObject({ objective: "new", status: "active" });
      // The next one is about the new goal.
      expect(controller.observe(unnamed)).toBe(true);
    });

    it.each([
      ["only recorded", { enforce: "advisory" as const }, true],
      ["judged here", { sentinel: async () => true }, true],
      // Codex keeps one goal, so the next one replaces it.
      ["one of its own", {}, false],
    ])("takes a goal it had blocked away before one that is %s", async (_what, options, cleared) => {
      const { controller, events, calls, unnamed } = keeper();
      controller.observe(parserGoalEvent({ objective: "old", status: "blocked", met: false }));
      await controller.setGoal("new", options);
      expect(calls[0]).toBe(cleared ? "clear" : "set new");
      expect(events.some((event) => event.objective === "old" && event.status === "cleared")).toBe(cleared);
      if (cleared) expect(controller.observe(unnamed)).toBe(false);
      expect(controller.getGoal()).toMatchObject({ objective: "new", status: "active" });
    });

    it("sets the same goal again in place", async () => {
      const { controller, calls } = keeper();
      await controller.setGoal("g");
      await controller.pauseGoal();
      await controller.setGoal("g");
      expect(calls).toEqual(["set g", "set g"]);
    });

    it("sets no new goal while the old one may still be on", async () => {
      const { controller, sends, calls } = keeper(async () => { throw new Error("timed out"); });
      await controller.setGoal("old");
      await expect(controller.setGoal("new", { enforce: "advisory" })).rejects.toThrow("didn't confirm");
      await expect(controller.setGoal("new")).rejects.toThrow("didn't confirm");
      expect(controller.getGoal()).toMatchObject({ objective: "old", status: "active" });
      expect({ sends, calls }).toEqual({ sends: [], calls: ["set old", "clear", "clear"] });
    });
  });

  describe("default sentinel loop (re-entrancy guard)", () => {
    // A realistic harness: every settled turn re-enters onTurnSettled, exactly
    // like a real session. This exercises the `evaluating` guard against the
    // default sentinel's own meta-turn settle triggering infinite recursion.
    function makeAutoHarness() {
      const sends: string[] = [];
      const events: GoalEvent[] = [];
      const resolvers: Array<(tr: TurnResult) => void> = [];
      const ref: { c?: GoalController } = {};
      const controller = new GoalController({
        providerType: "test",
        getSessionId: () => "s",
        send: (m: string): Promise<SendHandle> => {
          sends.push(m);
          let resolve!: (tr: TurnResult) => void;
          const result = new Promise<TurnResult>((res) => { resolve = res; });
          resolvers.push(resolve);
          // Simulate the session: a settled turn re-enters onTurnSettled.
          void result.then((tr) => ref.c?.onTurnSettled(tr));
          return Promise.resolve({ uuid: "u", result });
        },
        dispatch: (ev: StreamEvent) => { if (ev.type === "goal_status") events.push(ev); },
      });
      ref.c = controller;
      const settleNext = (tr: TurnResult): void => { resolvers.shift()?.(tr); };
      return { controller, sends, events, settleNext };
    }

    it("runs the meta-assessment loop to completion without runaway sends", async () => {
      const { controller, sends, settleNext } = makeAutoHarness();
      await controller.setGoal("reach the goal"); // emulated, default sentinel
      expect(sends).toEqual(["reach the goal"]); // kickoff

      settleNext(completedTurn()); // kickoff settles → sentinel sends assessment #1
      await flush();
      expect(sends).toHaveLength(2);

      settleNext(completedTurn("NO, not yet")); // assessment #1 → not met → nudge
      await flush();
      expect(sends).toHaveLength(3);
      expect(controller.getGoal()?.status).toBe("active");

      settleNext(completedTurn()); // nudge settles → sentinel sends assessment #2
      await flush();
      expect(sends).toHaveLength(4);

      settleNext(completedTurn("YES, fully done")); // assessment #2 → met
      await flush();
      expect(controller.getGoal()?.status).toBe("met");
      expect(sends).toHaveLength(4); // no runaway; meta-turn settles were ignored
    });
  });

  describe("hydrate (resume)", () => {
    it("restores reporting state without re-arming the loop", async () => {
      const { controller, sends } = makeHarness();
      controller.hydrate({
        objective: "resumed goal",
        status: "active",
        met: false,
        enforced: true,
        source: "host",
        updatedAt: "2026-06-25T00:00:00.000Z",
      });
      expect(controller.getGoal()?.objective).toBe("resumed goal");
      await controller.onTurnSettled(completedTurn()); // hydrate doesn't restart the loop
      expect(sends).toEqual([]);
    });

    it("never overwrites newer live goal state", async () => {
      const { controller } = makeHarness();
      await controller.setGoal("new live goal", { enforce: "advisory" });
      controller.hydrate({
        objective: "stale historical goal",
        status: "active",
        met: false,
        enforced: true,
        source: "host",
        updatedAt: "2026-06-25T00:00:00.000Z",
      });
      expect(controller.getGoal()?.objective).toBe("new live goal");
    });
  });
});
