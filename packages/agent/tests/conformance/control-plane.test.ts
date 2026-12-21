import { describe, expect, it, vi } from "vitest";
import { createSessionControls, restartSession, sessionControls, UNSUPPORTED_CONTROLS } from "../../src/control-plane.js";
import type { AgentSession, ProviderModule } from "../../src/types.js";

function legacySession() {
  return {
    state: "idle", sessionId: "original", send: vi.fn(async () => ({ uuid: "sent", result: Promise.resolve({ status: "completed" }) })),
    close: vi.fn(async () => {}), stopTask: vi.fn(async () => ({ stopped: true })),
  } as unknown as AgentSession;
}

describe("additive control plane", () => {
  it("does not drop structured parts when an adapter forgot its native hook", async () => {
    const session = legacySession();
    const controls = createSessionControls(session, { ...UNSUPPORTED_CONTROLS, imageSources: ["url"], structuredOutput: true });
    expect((await controls.sendMessage({ content: [{ type: "image", source: { type: "url", url: "https://example.invalid/image" } }] })).status).toBe("unsupported");
    expect((await controls.sendMessage({ content: [{ type: "text", text: "json" }], outputSchema: { type: "object" } })).status).toBe("unsupported");
    expect(session.send).not.toHaveBeenCalled();
  });
  it("keeps old string transport callers usable through the fallback", async () => {
    const session = legacySession();
    expect((await sessionControls(session).sendMessage({ content: [{ type: "text", text: "hello" }] })).status).toBe("ok");
    expect(session.send).toHaveBeenCalledWith("hello", undefined);
  });
  it("never invokes a mutation for empty or unsupported boundaries", async () => {
    const fork = vi.fn();
    const controls = createSessionControls(legacySession(), { ...UNSUPPORTED_CONTROLS, fork: ["turn"] }, { fork });
    expect(await controls.fork({ kind: "turn", id: "" })).toMatchObject({ status: "rejected", code: "invalid_boundary" });
    expect((await controls.fork({ kind: "message", id: "m1" })).status).toBe("unsupported");
    expect(fork).not.toHaveBeenCalled();
  });
  it("blocks history mutations while busy or closed", async () => {
    const session = legacySession();
    const fork = vi.fn();
    const controls = createSessionControls(session, { ...UNSUPPORTED_CONTROLS, fork: ["latest"] }, { fork });
    Object.assign(session, { state: "thinking" });
    expect(await controls.fork({ kind: "latest" })).toMatchObject({ status: "rejected", code: "busy" });
    Object.assign(session, { state: "closed" });
    expect(await controls.fork({ kind: "latest" })).toMatchObject({ status: "rejected", code: "closed" });
    expect(fork).not.toHaveBeenCalled();
  });
  it("classifies old native protocols as unsupported and uncertain mutations as failed", async () => {
    const session = legacySession();
    const stopTask = vi.fn(async () => { throw new Error("Unknown subtype stop_task"); });
    const fork = vi.fn(async () => { throw new Error("transport disappeared after request"); });
    const controls = createSessionControls(session, { ...UNSUPPORTED_CONTROLS, stopTask: true, fork: ["latest"] }, { stopTask, fork });
    expect((await controls.stopTask("task")).status).toBe("unsupported");
    expect(await controls.fork({ kind: "latest" })).toMatchObject({ status: "failed", mayHaveApplied: true });
    expect(session.stopTask).not.toHaveBeenCalled();
  });
  it("rejects stale steering before writing, and passes expected identity to the native hook", async () => {
    const steer = vi.fn(async (_message, expected) => ({ status: "ok" as const, value: { turnId: expected } }));
    let active: string | null = "turn-1";
    const controls = createSessionControls(legacySession(), { ...UNSUPPORTED_CONTROLS, steering: true }, { activeTurnId: () => active, steer });
    const message = { content: [{ type: "text" as const, text: "focus" }] };
    expect(await controls.steer(message, "old")).toMatchObject({ status: "rejected", code: "stale_turn" });
    expect(await controls.steer(message, "turn-1")).toMatchObject({ status: "ok", value: { turnId: "turn-1" } });
    active = null;
    expect(await controls.steer(message, "turn-1")).toMatchObject({ status: "rejected", code: "stale_turn" });
    expect(steer).toHaveBeenCalledTimes(1);
  });
  it("uses restart/resume only through the explicit helper with native identity and no inference", async () => {
    const session = legacySession();
    const replacement = legacySession();
    const createSession = vi.fn(async () => replacement);
    const provider = { capabilities: { resume: true }, createSession } as unknown as ProviderModule;
    const result = await restartSession(provider, session, { cwd: "/tmp", config: { model: "old" }, sessionParams: { custom: "preserved" } }, { model: "new" });
    expect(result).toMatchObject({ status: "ok", value: { mode: "restart_resume", approvalsSurvived: false } });
    expect(session.close).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledWith({ cwd: "/tmp", config: { model: "new" }, sessionParams: { custom: "preserved", sessionId: "original" } });
    expect(session.send).not.toHaveBeenCalled();
    expect(replacement.send).not.toHaveBeenCalled();
  });
  it("reports failed replacement and refuses implicit restart while busy", async () => {
    const session = legacySession();
    const createSession = vi.fn(async () => { throw new Error("startup failure"); });
    const provider = { capabilities: { resume: true }, createSession } as unknown as ProviderModule;
    Object.assign(session, { state: "thinking" });
    expect(await restartSession(provider, session, {}, { model: "new" })).toMatchObject({ status: "rejected", code: "busy" });
    expect(session.close).not.toHaveBeenCalled();
    Object.assign(session, { state: "idle" });
    expect(await restartSession(provider, session, {}, { model: "new" })).toMatchObject({ status: "failed", code: "restart_failed", mayHaveApplied: true });
  });
  it("refuses restart before closing when the runtime did not negotiate native resume", async () => {
    const session = legacySession();
    Object.assign(session, { controls: createSessionControls(session, UNSUPPORTED_CONTROLS) });
    const provider = { capabilities: { resume: true }, createSession: vi.fn() } as unknown as ProviderModule;
    expect((await restartSession(provider, session, {}, {})).status).toBe("unsupported");
    expect(session.close).not.toHaveBeenCalled();
    expect(provider.createSession).not.toHaveBeenCalled();
  });
  it("closes a replacement that resumed the wrong conversation", async () => {
    const session = legacySession();
    const replacement = legacySession();
    Object.assign(replacement, { sessionId: "wrong-session" });
    const provider = { capabilities: { resume: true }, createSession: vi.fn(async () => replacement) } as unknown as ProviderModule;
    expect(await restartSession(provider, session, {}, {})).toMatchObject({ status: "failed", code: "resume_identity_changed" });
    expect(replacement.close).toHaveBeenCalledOnce();
  });
  it("returns a typed failure if shutdown itself fails", async () => {
    const session = legacySession();
    Object.assign(session, { close: vi.fn(async () => { throw new Error("transport shutdown failed"); }) });
    const provider = { capabilities: { resume: true }, createSession: vi.fn() } as unknown as ProviderModule;
    expect(await restartSession(provider, session, {}, {})).toMatchObject({ status: "failed", code: "restart_failed" });
    expect(provider.createSession).not.toHaveBeenCalled();
  });
  it("changes startup-bound schemas through explicit restart, never live reconfiguration", async () => {
    const session = legacySession();
    const schema = { type: "object" };
    const createSession = vi.fn(async () => legacySession());
    const provider = { capabilities: { resume: true, controlPlane: { ...UNSUPPORTED_CONTROLS, structuredOutput: true } }, createSession } as unknown as ProviderModule;
    expect((await restartSession(provider, session, {}, { outputSchema: schema })).status).toBe("ok");
    expect(createSession).toHaveBeenCalledWith({ config: { outputSchema: schema }, sessionParams: { sessionId: "original" } });
    const unsupported = legacySession();
    const unsupportedProvider = { capabilities: { resume: true }, createSession } as unknown as ProviderModule;
    expect((await restartSession(unsupportedProvider, unsupported, {}, { outputSchema: schema })).status).toBe("unsupported");
    expect(unsupported.close).not.toHaveBeenCalled();
  });
});
