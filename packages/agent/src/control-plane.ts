import type { AgentSession, ProviderConfig, ProviderModule, SendHandle, SendOptions, SessionContext } from "./types.js";

/** Native operations never emulate history edits, steering, or attachments. */
export type ControlResult<T> =
  | { status: "ok"; value: T }
  | { status: "unsupported"; reason: string }
  | { status: "rejected"; code: "busy" | "closed" | "stale_turn" | "invalid_boundary" | "invalid_input"; reason: string }
  | { status: "failed"; code: string; reason: string; mayHaveApplied?: boolean };

/** turn/message include the boundary; before_message excludes it. Revert excludes its boundary. */
export type ForkBoundary = { kind: "latest" } | { kind: "turn" | "message" | "before_message"; id: string };
export type RevertBoundary = { kind: "before_turn" | "before_message"; id: string };
export type MessagePart =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "url"; url: string } | { type: "base64"; data: string; mediaType: string } | { type: "file"; path: string } };
export interface SessionMessage { content: readonly MessagePart[]; outputSchema?: Record<string, unknown> }
export interface ConversationSnapshot {
  sessionId: string;
  /** Native response, retained without flattening content or inventing messages. */
  native: unknown;
  entries: readonly { id: string; kind: "turn" | "message"; native: unknown }[];
  /** false means a provider page, never a claim that omitted history is gone. */
  complete: boolean;
  cursor?: string | null;
}
export interface BackgroundProcess { id: string; command?: string; cwd?: string; native: unknown }
export type LiveConfiguration = Pick<ProviderConfig, "model" | "effort" | "thinking" | "modeId" | "serviceTier">;
/** Startup-bound output schemas can be changed through explicit restart/resume. */
export type RestartConfiguration = LiveConfiguration & Pick<ProviderConfig, "outputSchema">;
export interface ControlCapabilities {
  /** Existing native resume is available without starting a replacement conversation. */
  resume: boolean;
  fork: readonly ForkBoundary["kind"][];
  snapshot: boolean;
  revert: readonly RevertBoundary["kind"][];
  /** Native conversation revert can also cancel provider-owned background work. */
  revertMayStopBackgroundTasks?: boolean;
  steering: boolean;
  /** Native source forms accepted by sendMessage, independent of existing send(string). */
  imageSources: readonly ("url" | "base64" | "file")[];
  structuredOutput: boolean;
  liveConfiguration: readonly (keyof LiveConfiguration)[];
  backgroundProcesses: boolean;
  stopTask: boolean;
  /** A control acknowledgement is not itself a terminal task event. */
  terminalStatus: "native" | "inferred" | "unavailable";
  approvalsSurviveRestart: false | "unknown";
  steeringInterruptsTools: boolean | "provider-defined" | "unsupported";
}
export interface SessionControls {
  readonly capabilities: ControlCapabilities;
  readonly activeTurnId: string | null;
  fork(boundary: ForkBoundary): Promise<ControlResult<{ sessionId: string }>>;
  snapshot(): Promise<ControlResult<ConversationSnapshot>>;
  revert(boundary: RevertBoundary): Promise<ControlResult<{ snapshot: ConversationSnapshot; filesRestored: false }>>;
  steer(message: SessionMessage, expectedTurnId: string): Promise<ControlResult<{ turnId: string }>>;
  sendMessage(message: SessionMessage, options?: SendOptions): Promise<ControlResult<SendHandle>>;
  reconfigure(changes: LiveConfiguration): Promise<ControlResult<{ applied: LiveConfiguration; mode: "live" | "next_turn" }>>;
  listBackgroundProcesses(): Promise<ControlResult<readonly BackgroundProcess[]>>;
  terminateBackgroundProcess(id: string): Promise<ControlResult<{ terminated: boolean }>>;
  stopTask(id: string): Promise<ControlResult<{ accepted: boolean }>>;
}

export const UNSUPPORTED_CONTROLS: ControlCapabilities = Object.freeze({
  resume: false, fork: [], snapshot: false, revert: [], revertMayStopBackgroundTasks: false, steering: false, imageSources: [], structuredOutput: false,
  liveConfiguration: [], backgroundProcesses: false, stopTask: false, terminalStatus: "unavailable",
  approvalsSurviveRestart: "unknown", steeringInterruptsTools: "unsupported",
});

export type ControlHooks = Partial<Omit<SessionControls, "capabilities" | "activeTurnId">> & { activeTurnId?: () => string | null };
export const unsupportedControl = (reason: string): ControlResult<never> => ({ status: "unsupported", reason });

/** Install an additive control surface. Native adapters supply only proved hooks. */
export function createSessionControls(session: AgentSession, capabilities: ControlCapabilities, hooks: ControlHooks = {}): SessionControls {
  const run = async <T>(name: string, fn: (() => Promise<ControlResult<T>>) | undefined, idle = false): Promise<ControlResult<T>> => {
    if (!fn) return unsupportedControl(`${name} is not supported by this session transport`);
    if (session.state === "closed") return { status: "rejected", code: "closed", reason: "Session is closed" };
    if (idle && session.state !== "idle") return { status: "rejected", code: "busy", reason: "Operation requires an idle session" };
    try { return await fn(); } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (/unknown (?:method|subtype|request)|method not found|not supported|unrecognized request|unsupported subtype/i.test(reason)) return unsupportedControl(reason);
      return { status: "failed", code: "native_error", reason, mayHaveApplied: name !== "snapshot" && name !== "listBackgroundProcesses" };
    }
  };
  const validMessage = (message: SessionMessage): string | null => {
    if (!Array.isArray(message.content) || !message.content.length) return "Message content must not be empty";
    if (message.outputSchema && !capabilities.structuredOutput) return "Structured output is not supported";
    for (const part of message.content) {
      if (part.type === "image" && !capabilities.imageSources.includes(part.source.type)) return `Image source ${part.source.type} is not supported`;
      if (part.type !== "image" && part.type !== "text") return "Unknown message part";
    }
    return null;
  };
  return {
    get capabilities() { return capabilities; },
    get activeTurnId() { return hooks.activeTurnId?.() ?? null; },
    fork: (boundary) => boundary.kind !== "latest" && !boundary.id
      ? Promise.resolve({ status: "rejected", code: "invalid_boundary", reason: "Boundary id must not be empty" })
      : run("fork", capabilities.fork.includes(boundary.kind) && hooks.fork ? () => hooks.fork!(boundary) : undefined, true),
    snapshot: () => run("snapshot", capabilities.snapshot && hooks.snapshot ? () => hooks.snapshot!() : undefined, true),
    revert: (boundary) => !boundary.id
      ? Promise.resolve({ status: "rejected", code: "invalid_boundary", reason: "Boundary id must not be empty" })
      : run("revert", capabilities.revert.includes(boundary.kind) && hooks.revert ? () => hooks.revert!(boundary) : undefined, true),
    steer: (message, expectedTurnId) => {
      if (!capabilities.steering || !hooks.steer) return Promise.resolve(unsupportedControl("Correlated same-turn steering is not supported"));
      if (!expectedTurnId || expectedTurnId !== hooks.activeTurnId?.()) return Promise.resolve({ status: "rejected", code: "stale_turn", reason: "Expected turn is no longer active" });
      const error = validMessage(message);
      if (error) return Promise.resolve(unsupportedControl(error));
      return run("steer", () => hooks.steer!(message, expectedTurnId));
    },
    sendMessage: (message, options) => {
      const error = validMessage(message);
      if (error) return Promise.resolve(unsupportedControl(error));
      if (!hooks.sendMessage && (message.outputSchema || message.content.some(part => part.type !== "text"))) return Promise.resolve(unsupportedControl("This transport has no structured message implementation"));
      return run("sendMessage", hooks.sendMessage ? () => hooks.sendMessage!(message, options) : () => session.send(message.content.map(p => p.type === "text" ? p.text : "").join("\n"), options).then(value => ({ status: "ok", value })));
    },
    reconfigure: (changes) => {
      if (Object.keys(changes).some(key => !capabilities.liveConfiguration.includes(key as keyof LiveConfiguration))) return Promise.resolve(unsupportedControl("One or more configuration fields require restart/resume"));
      return run("reconfigure", hooks.reconfigure ? () => hooks.reconfigure!(changes) : undefined, true);
    },
    listBackgroundProcesses: () => run("listBackgroundProcesses", capabilities.backgroundProcesses && hooks.listBackgroundProcesses ? () => hooks.listBackgroundProcesses!() : undefined),
    terminateBackgroundProcess: (id) => run("terminateBackgroundProcess", capabilities.backgroundProcesses && hooks.terminateBackgroundProcess ? () => hooks.terminateBackgroundProcess!(id) : undefined),
    stopTask: (id) => run("stopTask", capabilities.stopTask ? hooks.stopTask ? () => hooks.stopTask!(id) : () => session.stopTask(id).then(result => ({ status: "ok", value: { accepted: result.stopped } })) : undefined),
  };
}

/** Works with old/custom providers too; unsupported never becomes a successful no-op. */
export function sessionControls(session: AgentSession): SessionControls {
  return session.controls ?? createSessionControls(session, UNSUPPORTED_CONTROLS);
}

/** Explicit restart/resume fallback. Old approval callbacks do not survive this operation.
 * A failed replacement leaves the original closed; callers retain its native session id. */
export async function restartSession(provider: ProviderModule, session: AgentSession, context: SessionContext, changes: RestartConfiguration): Promise<ControlResult<{ session: AgentSession; mode: "restart_resume"; approvalsSurvived: false }>> {
  if (!provider.createSession || !(session.controls?.capabilities.resume ?? provider.capabilities.resume) || !session.sessionId) return unsupportedControl("Native resume is unavailable");
  if (changes.outputSchema !== undefined && !provider.capabilities.controlPlane?.structuredOutput) return unsupportedControl("This provider has no native output-schema contract");
  if (session.state !== "idle") return { status: "rejected", code: session.state === "closed" ? "closed" : "busy", reason: "Restart/resume requires an idle live session" };
  const sessionId = session.sessionId;
  try {
    await session.close();
    const replacement = await provider.createSession({ ...context, config: { ...context.config, ...changes }, sessionParams: { ...context.sessionParams, sessionId } });
    if (replacement.sessionId !== null && replacement.sessionId !== sessionId) {
      await replacement.close();
      return { status: "failed", code: "resume_identity_changed", reason: "Native resume returned a different conversation; replacement was closed", mayHaveApplied: true };
    }
    return { status: "ok", value: { session: replacement, mode: "restart_resume", approvalsSurvived: false } };
  } catch (error) { return { status: "failed", code: "restart_failed", reason: error instanceof Error ? error.message : String(error), mayHaveApplied: true }; }
}
