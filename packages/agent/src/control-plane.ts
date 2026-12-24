import type { AgentSession, ProviderConfig, ProviderModule, SessionContext, StopTaskResult } from "./types.js";
import type { Conversation } from "./conversations.js";
import { checkMessage, SessionMessageError, type SessionMessage } from "./messages.js";

/** Native operations never emulate history edits, steering, or attachments. */
export type ControlResult<T> =
  | { status: "ok"; value: T }
  | { status: "unsupported"; reason: string }
  | { status: "rejected"; code: "busy" | "closed" | "stale_turn" | "invalid_boundary" | "invalid_input" | "not_found"; reason: string }
  /** `mayHaveApplied` is true when the provider never said whether it did the work. */
  | { status: "failed"; code: string; reason: string; mayHaveApplied: boolean };

/** Thrown inside an adapter to answer with a specific outcome. */
export class ControlFailure extends Error {
  constructor(readonly result: Exclude<ControlResult<never>, { status: "ok" }>) {
    super(result.reason);
    this.name = "ControlFailure";
  }
}

/** The provider answered, and the answer was no. Nothing changed. */
export function nativeRefusal(reason: string): ControlFailure {
  return new ControlFailure({ status: "failed", code: "native_error", reason, mayHaveApplied: false });
}

export const unsupportedControl = (reason: string): ControlResult<never> => ({ status: "unsupported", reason });

/** Turn whatever an adapter threw into a result. Only an unexplained failure of
 *  a change is reported as possibly applied. */
export function controlFailureResult(error: unknown, changes: boolean): Exclude<ControlResult<never>, { status: "ok" }> {
  if (error instanceof ControlFailure) return error.result;
  if (error instanceof SessionMessageError) {
    return error.code === "unsupported_message"
      ? { status: "unsupported", reason: error.message }
      : { status: "rejected", code: "invalid_input", reason: error.message };
  }
  return { status: "failed", code: "native_error", reason: error instanceof Error ? error.message : String(error), mayHaveApplied: changes };
}

/** Run the steps that only read: a failure here means nothing happened yet. */
export async function beforeChange<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) { throw new ControlFailure(controlFailureResult(error, false)); }
}

/** Run the steps after one that already changed something: a refusal here no
 *  longer means nothing happened. */
export async function afterChange<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    const result = controlFailureResult(error, true);
    throw new ControlFailure({ status: "failed", code: result.status === "failed" ? result.code : "partially_applied", reason: result.reason, mayHaveApplied: true });
  }
}

export interface BackgroundProcess { id: string; command?: string; cwd?: string; native: unknown }
export type LiveConfiguration = Pick<ProviderConfig, "model" | "effort" | "thinking" | "modeId" | "serviceTier">;
/** A restart can also change what a provider fixes at startup. `outputSchema: null` goes back to plain answers. */
export type RestartConfiguration = LiveConfiguration & Pick<ProviderConfig, "planMode"> & { outputSchema?: ProviderConfig["outputSchema"] | null };

export interface ControlCapabilities {
  /** The conversation can be reopened by session id, which restartSession() needs. */
  resume: boolean;
  /** `revert()` can drop turns from the live conversation. */
  revert: boolean;
  /** Reverting can also cancel the provider's own background work. */
  revertMayStopBackgroundTasks: boolean;
  /** `steer()` can add to the running turn. */
  steering: boolean;
  /** Images `send()` takes. */
  imageSources: readonly ("url" | "base64" | "file")[];
  /** `"session"`: config.outputSchema only, fixed at startup. `"message"`: also per send(). */
  structuredOutput: false | "session" | "message";
  /** What `reconfigure()` changes without a restart. */
  liveConfiguration: readonly (keyof LiveConfiguration)[];
  /** What `restartSession()` changes: only settings the provider really applies when it reopens a conversation. */
  restartConfiguration: readonly (keyof RestartConfiguration)[];
  backgroundProcesses: boolean;
  /** `stopTask()` can stop one `background_task`. */
  stopTask: boolean;
  /** Whether a finished turn's status comes from the provider. */
  terminalStatus: "native" | "inferred" | "unavailable";
  /** Pending approvals after a restart. */
  approvalsSurviveRestart: false | "unknown";
  /** Whether steering cuts short a tool that is already running. */
  steeringInterruptsTools: boolean | "provider-defined" | "unsupported";
}

/** Controls on a live session. Reading and forking a conversation don't need one:
 *  see providerConversations(). */
export interface SessionControls {
  readonly capabilities: ControlCapabilities;
  readonly activeTurnId: string | null;
  /** What `reconfigure()` has changed so far. restartSession() carries it over. */
  readonly configuration: RestartConfiguration;
  /** Add to the running turn. Never starts a turn: a turn that has ended is `stale_turn`. */
  steer(message: string | SessionMessage, expectedTurnId: string): Promise<ControlResult<{ turnId: string }>>;
  /** Drop this turn and everything after it, then read the conversation back. Files on disk stay as they are. */
  revert(beforeTurnId: string): Promise<ControlResult<{ conversation: Conversation; filesRestored: false }>>;
  /** Change settings between turns. `applied` is what the provider settled on. Where plan mode is
   *  one of its modes, choosing another also reports `planMode: false`. */
  reconfigure(changes: LiveConfiguration): Promise<ControlResult<{ applied: RestartConfiguration; mode: "live" | "next_turn" }>>;
  listBackgroundProcesses(): Promise<ControlResult<readonly BackgroundProcess[]>>;
  terminateBackgroundProcess(id: string): Promise<ControlResult<{ terminated: boolean }>>;
  /** Ask for one background task to stop. Its `background_task` event says when it has. */
  stopTask(taskId: string): Promise<ControlResult<{ accepted: boolean }>>;
}

export const UNSUPPORTED_CONTROLS: ControlCapabilities = Object.freeze({
  resume: false, revert: false, revertMayStopBackgroundTasks: false, steering: false, imageSources: [], structuredOutput: false as const,
  liveConfiguration: [], restartConfiguration: [], backgroundProcesses: false, stopTask: false, terminalStatus: "unavailable" as const,
  approvalsSurviveRestart: "unknown" as const, steeringInterruptsTools: "unsupported" as const,
});

/**
 * Keeps revert and reconfigure apart from sends. One runs at a time, and a send
 * made meanwhile waits for it, so the turn starts with the change in place.
 */
export class ControlGate {
  private active: Promise<unknown> | null = null;
  get busy(): boolean { return this.active !== null; }
  async run<T>(operation: () => Promise<T>): Promise<T> {
    const running = operation();
    this.active = running;
    try { return await running; } finally { this.active = null; }
  }
  /** Resolves once nothing is running. Only await it while `busy`, so an ordinary send stays synchronous. */
  async settled(): Promise<void> {
    while (this.active) await this.active.catch(() => undefined);
  }
}

export interface ControlHooks extends Partial<Pick<SessionControls, "revert" | "reconfigure" | "listBackgroundProcesses" | "terminateBackgroundProcess" | "stopTask">> {
  activeTurnId?: () => string | null;
  steer?(message: SessionMessage, expectedTurnId: string): Promise<ControlResult<{ turnId: string }>>;
  /** Share it with the session's send() so sends wait for a change in progress. */
  gate?: ControlGate;
}

const definedOnly = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;

/** Apply changes to a config. A newly chosen effort replaces a model variant,
 *  which would otherwise win over it. */
export function applyConfiguration(config: ProviderConfig | undefined, changes: RestartConfiguration): ProviderConfig {
  const { outputSchema, ...rest } = definedOnly(changes);
  const next: ProviderConfig = { ...config, ...rest, ...(outputSchema ? { outputSchema } : {}) };
  if (outputSchema === null) delete next.outputSchema;
  if (changes.effort !== undefined) delete next.modelVariant;
  return next;
}

/** Each session's gate, so a restart can tell that a change is still running. */
const gates = new WeakMap<SessionControls, ControlGate>();

/** Install the control surface. Adapters supply only the hooks their provider really has. */
export function createSessionControls(session: AgentSession, capabilities: ControlCapabilities, hooks: ControlHooks = {}): SessionControls {
  const gate = hooks.gate ?? new ControlGate();
  let configuration: RestartConfiguration = {};
  const run = async <T>(changes: boolean, fn: (() => Promise<ControlResult<T>>) | false | undefined, unsupported: string): Promise<ControlResult<T>> => {
    if (!fn) return unsupportedControl(unsupported);
    if (session.state === "closed") return { status: "rejected", code: "closed", reason: "Session is closed" };
    try { return await fn(); } catch (error) { return controlFailureResult(error, changes); }
  };
  /** Changes to the conversation or its settings, which need the session to themselves. */
  const exclusive = <T>(fn: (() => Promise<ControlResult<T>>) | false | undefined, unsupported: string): Promise<ControlResult<T>> =>
    run<T>(true, fn && (async () => {
      if (session.state !== "idle") return { status: "rejected", code: "busy", reason: "Wait for the current turn to finish" };
      if (gate.busy) return { status: "rejected", code: "busy", reason: "Another control operation is in progress" };
      return gate.run(fn);
    }), unsupported);
  const controls: SessionControls = {
    get capabilities() { return capabilities; },
    get activeTurnId() { return hooks.activeTurnId?.() ?? null; },
    get configuration() { return configuration; },
    steer: (message, expectedTurnId) => run(true, capabilities.steering && hooks.steer && (async () => {
      if (!expectedTurnId || expectedTurnId !== hooks.activeTurnId?.()) return { status: "rejected", code: "stale_turn", reason: "That turn is no longer running" };
      if (typeof message !== "string" && message.outputSchema) return unsupportedControl("A running turn's output schema can't change");
      return hooks.steer!(checkMessage(message, capabilities), expectedTurnId);
    }), "This provider can't add to a running turn"),
    revert: (beforeTurnId) => exclusive(capabilities.revert && hooks.revert && (async () => {
      if (!beforeTurnId) return { status: "rejected", code: "invalid_boundary", reason: "Turn id must not be empty" };
      return hooks.revert!(beforeTurnId);
    }), "This provider can't revert a conversation"),
    reconfigure: (changes) => {
      const wanted = definedOnly(changes);
      const fixed = Object.keys(wanted).filter((key) => !capabilities.liveConfiguration.includes(key as keyof LiveConfiguration));
      return exclusive(fixed.length === 0 && hooks.reconfigure && (async () => {
        if (Object.keys(wanted).length === 0) return { status: "rejected", code: "invalid_input", reason: "Nothing to change" };
        const result = await hooks.reconfigure!(wanted);
        if (result.status === "ok") configuration = { ...configuration, ...result.value.applied };
        return result;
      }), fixed.length ? `Changing ${fixed.join(", ")} needs restartSession()` : "This provider can't change settings on a live session");
    },
    listBackgroundProcesses: () => run(false, capabilities.backgroundProcesses && hooks.listBackgroundProcesses, "This provider doesn't list background processes"),
    terminateBackgroundProcess: (id) => run(true, capabilities.backgroundProcesses && hooks.terminateBackgroundProcess && (() => hooks.terminateBackgroundProcess!(id)), "This provider can't end a background process"),
    stopTask: (id) => run(true, capabilities.stopTask && hooks.stopTask && (() => hooks.stopTask!(id)), "This provider can't stop one background task"),
  };
  gates.set(controls, gate);
  return controls;
}

/** `session.stopTask()`, the yes-or-no form of `controls.stopTask()`. */
export async function stopTaskWith(controls: SessionControls, taskId: string): Promise<StopTaskResult> {
  const result = await controls.stopTask(taskId);
  return { stopped: result.status === "ok" && result.value.accepted };
}

/** A session's controls, including sessions from custom providers that have none. */
export function sessionControls(session: AgentSession): SessionControls {
  return session.controls ?? createSessionControls(session, UNSUPPORTED_CONTROLS);
}

export interface RestartedSession {
  session: AgentSession;
  /** The context the new session started with. Pass it to the next restartSession(). */
  context: SessionContext;
  /** Approvals waiting on the old session are gone. */
  approvalsSurvived: false;
}

/**
 * Close a session and reopen the same conversation with other settings, for
 * changes `reconfigure()` can't make. Settings changed live carry over.
 *
 * Checks everything it can before closing. After that a failure leaves the
 * original closed: its conversation is still saved under the same session id.
 */
export async function restartSession(provider: ProviderModule, session: AgentSession, context: SessionContext, changes: RestartConfiguration): Promise<ControlResult<RestartedSession>> {
  const sessionId = session.sessionId;
  const { resume, restartConfiguration, liveConfiguration } = session.controls?.capabilities
    ?? { ...(provider.capabilities.controlPlane ?? UNSUPPORTED_CONTROLS), resume: provider.capabilities.resume };
  if (session.state !== "idle") return { status: "rejected", code: session.state === "closed" ? "closed" : "busy", reason: "Restarting needs an idle session" };
  if (session.controls && gates.get(session.controls)?.busy) return { status: "rejected", code: "busy", reason: "Another control operation is in progress" };
  if (!provider.createSession || !resume) return unsupportedControl("This provider can't reopen a conversation");
  const cannot = (settings: RestartConfiguration) => (Object.keys(definedOnly(settings)) as (keyof RestartConfiguration)[]).filter((key) => !restartConfiguration.includes(key));
  const fixed = cannot(changes);
  if (fixed.length > 0) {
    return unsupportedControl(fixed.every((key) => (liveConfiguration as readonly string[]).includes(key))
      ? `Change ${fixed.join(", ")} with reconfigure(), which needs no restart`
      : `Restarting this session can't change ${fixed.join(", ")}`);
  }
  const lost = cannot(session.controls?.configuration ?? {});
  if (lost.length > 0) return unsupportedControl(`Restarting would lose the ${lost.join(", ")} chosen with reconfigure()`);
  if (!sessionId) return { status: "rejected", code: "invalid_input", reason: "The conversation has no id until its first turn. Start a new session instead" };
  const config = applyConfiguration(applyConfiguration(context.config, session.controls?.configuration ?? {}), changes);
  // Plan mode wins over a mode, and on some providers it also makes the session read-only. Neither
  // ignoring the mode nor quietly lifting that is right, so the caller decides.
  if (changes.modeId !== undefined && config.planMode && changes.planMode === undefined) {
    return { status: "rejected", code: "invalid_input", reason: "planMode is on and can override modeId. Pass planMode as well" };
  }
  const next: SessionContext = {
    ...context,
    config,
    sessionParams: { ...context.sessionParams, sessionId },
  };
  try {
    await session.close();
    const replacement = await provider.createSession(next);
    if (replacement.sessionId !== null && replacement.sessionId !== sessionId) {
      await replacement.close();
      return { status: "failed", code: "resume_identity_changed", reason: "The provider opened a different conversation, so it was closed", mayHaveApplied: true };
    }
    return { status: "ok", value: { session: replacement, context: next, approvalsSurvived: false } };
  } catch (error) {
    return { status: "failed", code: "restart_failed", reason: error instanceof Error ? error.message : String(error), mayHaveApplied: true };
  }
}
