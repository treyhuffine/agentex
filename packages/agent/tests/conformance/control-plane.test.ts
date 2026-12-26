import { describe, expect, it, vi } from "vitest";
import {
  afterChange, beforeChange, ControlFailure, ControlGate, createSessionControls, nativeRefusal, restartSession, sessionControls, stopTaskWith,
  UNSUPPORTED_CONTROLS, type ControlCapabilities, type ControlHooks,
} from "../../src/control-plane.js";
import { checkMessage, messageText, SessionMessageError } from "../../src/messages.js";
import type { AgentSession, ProviderModule, SessionContext } from "../../src/types.js";

function fakeSession(extra: Partial<AgentSession> = {}): AgentSession {
  return {
    state: "idle", sessionId: "original", send: vi.fn(), close: vi.fn(async () => {}), ...extra,
  } as unknown as AgentSession;
}
const controlsWith = (capabilities: Partial<ControlCapabilities>, hooks: ControlHooks = {}, session = fakeSession()) =>
  createSessionControls(session, { ...UNSUPPORTED_CONTROLS, ...capabilities }, hooks);
const image = { type: "image" as const, source: { type: "base64" as const, mediaType: "image/png", data: "AA==" } };

describe("session controls", () => {
  it("answers unsupported without touching the session when a provider has no controls", async () => {
    const session = fakeSession();
    const controls = sessionControls(session);
    const answers = await Promise.all([
      controls.steer("x", "turn"), controls.revert("turn"), controls.reconfigure({ model: "m" }),
      controls.listBackgroundProcesses(), controls.terminateBackgroundProcess("1"), controls.stopTask("1"),
    ]);
    expect(answers.map((answer) => answer.status)).toEqual(Array(6).fill("unsupported"));
    expect(session.send).not.toHaveBeenCalled();
  });

  it("never calls a hook the capabilities don't offer, or a capability with no hook", async () => {
    const revert = vi.fn();
    expect(await controlsWith({ revert: false }, { revert }).revert("turn")).toMatchObject({ status: "unsupported" });
    expect(revert).not.toHaveBeenCalled();
    expect(await controlsWith({ revert: true }).revert("turn")).toMatchObject({ status: "unsupported" });
  });

  it("changes the conversation only while idle, and one change at a time", async () => {
    const session = fakeSession();
    let finish = () => {};
    const revert = vi.fn(() => new Promise<never>((_resolve, reject) => { finish = () => reject(nativeRefusal("no")); }));
    const reconfigure = vi.fn();
    const controls = controlsWith({ revert: true, liveConfiguration: ["model"] }, { revert, reconfigure }, session);
    Object.assign(session, { state: "thinking" });
    expect(await controls.revert("turn")).toMatchObject({ status: "rejected", code: "busy" });
    Object.assign(session, { state: "closed" });
    expect(await controls.revert("turn")).toMatchObject({ status: "rejected", code: "closed" });
    Object.assign(session, { state: "idle" });
    expect(await controls.revert("")).toMatchObject({ status: "rejected", code: "invalid_boundary" });
    expect(revert).not.toHaveBeenCalled();
    const running = controls.revert("turn");
    expect(await controls.reconfigure({ model: "m" })).toMatchObject({ status: "rejected", code: "busy" });
    finish();
    expect(await running).toEqual({ status: "failed", code: "native_error", reason: "no", mayHaveApplied: false });
    expect(reconfigure).not.toHaveBeenCalled();
  });

  it("holds a send until the change in progress is done", async () => {
    const gate = new ControlGate();
    const order: string[] = [];
    let finish = () => {};
    const change = gate.run(() => new Promise<void>((resolve) => { finish = resolve; })).then(() => order.push("changed"));
    const send = gate.settled().then(() => order.push("sent"));
    finish();
    await Promise.all([change, send]);
    expect(order).toEqual(["changed", "sent"]);
    expect(gate.busy).toBe(false);
  });

  it("says a change may have applied only when nobody knows", async () => {
    const outcome = async (work: () => Promise<never>) => controlsWith({ stopTask: true }, { stopTask: work }).stopTask("task");
    const lost = async (): Promise<never> => { throw new Error("connection lost"); };
    const refused = async (): Promise<never> => { throw nativeRefusal("no"); };
    expect(await outcome(lost)).toMatchObject({ status: "failed", mayHaveApplied: true });
    expect(await outcome(refused)).toMatchObject({ status: "failed", mayHaveApplied: false });
    expect(await outcome(() => beforeChange(lost))).toMatchObject({ status: "failed", mayHaveApplied: false });
    expect(await outcome(() => afterChange(refused))).toMatchObject({ status: "failed", mayHaveApplied: true });
    expect(await outcome(() => afterChange(async () => { throw new ControlFailure({ status: "rejected", code: "not_found", reason: "gone" }); })))
      .toMatchObject({ status: "failed", code: "partially_applied", mayHaveApplied: true });
    // Reading never changes anything.
    expect(await controlsWith({ backgroundProcesses: true }, { listBackgroundProcesses: lost }).listBackgroundProcesses()).toMatchObject({ status: "failed", mayHaveApplied: false });
  });

  it("steers only the turn the caller names", async () => {
    const steer = vi.fn(async (_message, turnId: string) => ({ status: "ok" as const, value: { turnId } }));
    let active: string | null = "turn-1";
    const controls = controlsWith({ steering: true, structuredOutput: "message" }, { activeTurnId: () => active, steer });
    expect(await controls.steer("focus", "old")).toMatchObject({ status: "rejected", code: "stale_turn" });
    expect(await controls.steer({ content: [image] }, "turn-1")).toMatchObject({ status: "unsupported" });
    expect(await controls.steer({ content: [{ type: "text", text: "x" }], outputSchema: {} }, "turn-1")).toMatchObject({ status: "unsupported" });
    expect(steer).not.toHaveBeenCalled();
    expect(await controls.steer("focus", "turn-1")).toEqual({ status: "ok", value: { turnId: "turn-1" } });
    expect(steer).toHaveBeenCalledWith({ content: [{ type: "text", text: "focus" }] }, "turn-1");
    active = null;
    expect(await controls.steer("focus", "turn-1")).toMatchObject({ status: "rejected", code: "stale_turn" });
  });

  it("remembers what the provider settled on, and changes nothing when one setting is fixed", async () => {
    const reconfigure = vi.fn(async (changes) => ({ status: "ok" as const, value: { applied: { ...changes, model: "resolved" }, mode: "live" as const } }));
    const controls = controlsWith({ liveConfiguration: ["model", "effort"] }, { reconfigure });
    expect(await controls.reconfigure({ model: "m", thinking: "high" })).toMatchObject({ status: "unsupported", reason: expect.stringContaining("thinking") });
    expect(await controls.reconfigure({ model: undefined })).toMatchObject({ status: "rejected", code: "invalid_input" });
    expect(reconfigure).not.toHaveBeenCalled();
    await controls.reconfigure({ model: "m", effort: "low", thinking: undefined });
    expect(controls.configuration).toEqual({ model: "resolved", effort: "low" });
  });

  it("gives session.stopTask() the same answer as a yes or no", async () => {
    const accepting = (accepted: boolean) => controlsWith({ stopTask: true }, { stopTask: async () => ({ status: "ok", value: { accepted } }) });
    expect(await stopTaskWith(accepting(true), "task")).toEqual({ stopped: true });
    expect(await stopTaskWith(accepting(false), "task")).toEqual({ stopped: false });
    expect(await stopTaskWith(controlsWith({}), "task")).toEqual({ stopped: false });
  });
});

describe("messages", () => {
  const takes = (imageSources: ControlCapabilities["imageSources"], structuredOutput: ControlCapabilities["structuredOutput"] = false) => ({ imageSources, structuredOutput });
  const refusal = (run: () => unknown) => { try { run(); } catch (error) { return error; } return null; };

  it("checks every part before any is sent", () => {
    const mixed = { content: [{ type: "text" as const, text: "look" }, image] };
    expect(refusal(() => checkMessage(mixed, takes(["url"])))).toMatchObject({ name: "SessionMessageError", code: "unsupported_message" });
    expect(checkMessage(mixed, takes(["base64"]))).toBe(mixed);
    expect(messageText(mixed)).toBe("look");
    expect(checkMessage("plain", takes([]))).toEqual({ content: [{ type: "text", text: "plain" }] });
  });

  it("tells a message that is wrong from one this provider can't take", () => {
    expect(refusal(() => checkMessage({ content: [] }, takes([])))).toBeInstanceOf(SessionMessageError);
    expect(refusal(() => checkMessage({ content: [] }, takes([])))).toMatchObject({ code: "invalid_message" });
    expect(refusal(() => checkMessage({ content: [{ type: "video" }] } as never, takes([])))).toMatchObject({ code: "invalid_message" });
    const structured = { content: [{ type: "text" as const, text: "x" }], outputSchema: {} };
    expect(refusal(() => checkMessage(structured, takes([], "session")))).toMatchObject({ code: "unsupported_message", message: expect.stringContaining("restartSession()") });
    expect(refusal(() => checkMessage(structured, takes([])))).toMatchObject({ code: "unsupported_message" });
    expect(checkMessage(structured, takes([], "message"))).toBe(structured);
  });
});

describe("restartSession", () => {
  const providerWith = (createSession: unknown, controlPlane: Partial<ControlCapabilities> = {}) =>
    ({ capabilities: { resume: true, controlPlane: { ...UNSUPPORTED_CONTROLS, restartConfiguration, ...controlPlane } }, createSession }) as unknown as ProviderModule;
  const restartConfiguration = ["model", "effort", "modeId", "planMode", "outputSchema"] as const;

  it("reopens the same conversation without running the model", async () => {
    const session = fakeSession();
    const replacement = fakeSession();
    const createSession = vi.fn(async () => replacement);
    const context: SessionContext = { cwd: "/tmp", config: { model: "old" }, sessionParams: { custom: "kept" } };
    const result = await restartSession(providerWith(createSession), session, context, { model: "new" });
    const next = { cwd: "/tmp", config: { model: "new" }, sessionParams: { custom: "kept", sessionId: "original" } };
    expect(result).toEqual({ status: "ok", value: { session: replacement, context: next, approvalsSurvived: false } });
    expect(session.close).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledWith(next);
    expect(session.send).not.toHaveBeenCalled();
    expect(replacement.send).not.toHaveBeenCalled();
    expect(context.config).toEqual({ model: "old" });
  });

  it("carries over what was changed live, and a new effort replaces a model variant", async () => {
    const session = fakeSession();
    const controls = createSessionControls(session, { ...UNSUPPORTED_CONTROLS, resume: true, liveConfiguration: ["model"], restartConfiguration },
      { reconfigure: async (changes) => ({ status: "ok", value: { applied: changes, mode: "live" } }) });
    Object.assign(session, { controls });
    await controls.reconfigure({ model: "live" });
    const createSession = vi.fn(async (_context: SessionContext) => fakeSession());
    await restartSession(providerWith(createSession), session, { config: { model: "old", modelVariant: "max" } }, { effort: "low" });
    expect(createSession.mock.calls[0]![0].config).toEqual({ model: "live", effort: "low" });
  });

  it("refuses what it can before closing anything", async () => {
    const createSession = vi.fn(async () => fakeSession());
    const attempt = async (extra: Partial<AgentSession>, changes = {}, context: SessionContext = {}) => {
      const session = fakeSession(extra);
      const result = await restartSession(providerWith(createSession), session, context, changes);
      expect(session.close).not.toHaveBeenCalled();
      return result;
    };
    expect(await attempt({ state: "thinking" })).toMatchObject({ status: "rejected", code: "busy" });
    expect(await attempt({ state: "closed" })).toMatchObject({ status: "rejected", code: "closed" });
    expect(await attempt({ sessionId: null })).toMatchObject({ status: "rejected", code: "invalid_input" });
    expect(await attempt({ controls: controlsWith({ resume: false }) })).toMatchObject({ status: "unsupported" });
    expect(await attempt({}, { serviceTier: "fast" })).toMatchObject({ status: "unsupported", reason: expect.stringContaining("serviceTier") });
    // A session's own answer wins over what its provider can do at best.
    expect(await attempt({ controls: controlsWith({ resume: true, restartConfiguration: ["model"] }) }, { outputSchema: {} })).toMatchObject({ status: "unsupported" });
    expect(await attempt({ controls: controlsWith({ resume: true, liveConfiguration: ["thinking"] }) }, { thinking: "high" })).toMatchObject({ status: "unsupported", reason: expect.stringContaining("reconfigure()") });
    expect(await attempt({}, { modeId: "build" }, { config: { planMode: true } })).toMatchObject({ status: "rejected", code: "invalid_input", reason: expect.stringContaining("planMode") });
    expect(createSession).not.toHaveBeenCalled();
  });

  it("waits for a change that's still running, and never drops one made live", async () => {
    let finish = () => {};
    const session = fakeSession();
    const controls = controlsWith({ resume: true, revert: true, liveConfiguration: ["thinking"], restartConfiguration }, {
      revert: () => new Promise((_resolve, reject) => { finish = () => reject(nativeRefusal("no")); }),
      reconfigure: async (changes) => ({ status: "ok", value: { applied: changes, mode: "live" } }),
    }, session);
    Object.assign(session, { controls });
    const provider = providerWith(vi.fn(async () => fakeSession()));
    const reverting = controls.revert("turn");
    expect(await restartSession(provider, session, {}, { model: "new" })).toMatchObject({ status: "rejected", code: "busy" });
    finish();
    await reverting;
    await controls.reconfigure({ thinking: "high" });
    expect(await restartSession(provider, session, {}, { model: "new" })).toMatchObject({ status: "unsupported", reason: expect.stringContaining("lose the thinking") });
    expect(session.close).not.toHaveBeenCalled();
  });

  it("sets and clears an output schema fixed at startup, and leaves plan mode when asked to", async () => {
    const createSession = vi.fn(async (_context: SessionContext) => fakeSession());
    const provider = providerWith(createSession, { structuredOutput: "session" });
    expect(await restartSession(provider, fakeSession(), { config: { model: "m", outputSchema: { type: "object" } } }, { outputSchema: null })).toMatchObject({ status: "ok" });
    expect(createSession.mock.calls.pop()![0].config).toEqual({ model: "m" });
    expect(await restartSession(provider, fakeSession(), { config: { planMode: true } }, { outputSchema: { type: "object" }, modeId: "build", planMode: false })).toMatchObject({ status: "ok" });
    expect(createSession.mock.calls[0]![0].config).toEqual({ outputSchema: { type: "object" }, modeId: "build", planMode: false });
  });

  it("reports a failure after closing, and never keeps the wrong conversation", async () => {
    const failing = providerWith(vi.fn(async () => { throw new Error("startup failure"); }));
    expect(await restartSession(failing, fakeSession(), {}, { model: "new" })).toMatchObject({ status: "failed", code: "restart_failed", mayHaveApplied: true });
    const wrong = fakeSession({ sessionId: "another" });
    expect(await restartSession(providerWith(async () => wrong), fakeSession(), {}, {})).toMatchObject({ status: "failed", code: "resume_identity_changed" });
    expect(wrong.close).toHaveBeenCalledOnce();
    const createSession = vi.fn();
    const stuck = fakeSession({ close: vi.fn(async () => { throw new Error("shutdown failed"); }) });
    expect(await restartSession(providerWith(createSession), stuck, {}, {})).toMatchObject({ status: "failed", code: "restart_failed" });
    expect(createSession).not.toHaveBeenCalled();
  });
});
