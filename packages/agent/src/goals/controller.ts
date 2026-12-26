import type {
  ClearGoalResult,
  GoalCapability,
  GoalOptions,
  GoalSentinel,
  GoalState,
  PauseGoalResult,
  SendHandle,
  SetGoalResult,
  StreamEvent,
  TurnResult,
} from "../types.js";
import type { SessionMessage } from "../messages.js";
import {
  GOAL_OBJECTIVE_MAX,
  type GoalStatusEvent,
  type NormalizedGoalFields,
  goalStateFromEvent,
  isTerminalGoalStatus,
  optionalGoalFields,
} from "./normalize.js";
import {
  buildKickoffMessage,
  createDefaultSentinel,
  defaultNudge,
  runSentinel,
} from "./sentinel.js";

/** What a native arm did. */
export interface NativeGoalArm {
  armed: boolean;
  /**
   * The turn it sent to start the work. Kept when `armed` is false: a provider
   * that took the message but not the goal has already been told what to do, so
   * the emulation engine takes over without saying it again.
   */
  turn?: SendHandle;
}

/**
 * Everything a session must supply so the `GoalController` can run goals on its
 * behalf. The two wiring seams every session already has — an event-dispatch
 * point and a turn-settle point — are exposed via `dispatch` and the session
 * calling `observe`/`onTurnSettled`.
 */
export interface GoalControllerDeps {
  /** Provider type, for `goal_status` event base fields + display. */
  providerType: string;
  /** Current session/thread id for event base fields. */
  getSessionId: () => string | null;
  /**
   * Drive one turn — a continuation, the initial kickoff, the default
   * sentinel's meta-turn, or (for native providers) the `/goal` command itself.
   * Usually `session.send` bound to the session.
   */
  send: (message: string | SessionMessage) => Promise<SendHandle>;
  /**
   * Push a synthetic `goal_status` event to the host through the SAME channel
   * the session uses for parsed events. Only the controller calls this, and
   * only for emulation transitions — native transitions come from the parser.
   */
  dispatch: (event: StreamEvent) => void;
  /** Transcript path for sentinel context. */
  getTranscriptPath?: () => string | null;
  /** This provider's goal capability (undefined → treated as emulated). */
  capability?: GoalCapability;
  /**
   * Native arm. Implement for providers with native goal support (Claude sends
   * `/goal <objective>`; Codex sends `message` and sets the thread goal).
   * Return true (or `armed: true`) if armed natively — the controller then
   * relies on parser-emitted `goal_status` events and does NOT run the
   * emulation loop. Return false to fall back to emulation. Only invoked for
   * `enforce:"provider"` with no custom sentinel.
   */
  armNative?: (objective: string, message?: string | SessionMessage) => Promise<boolean | NativeGoalArm>;
  /**
   * Native clear (Claude sends `/goal clear`; Codex clears thread state).
   * Resolves false when the provider won't report it as a `goal_status`, so
   * the controller does. Rejects when the provider didn't confirm it, so it may
   * still be working toward the goal.
   */
  clearNative?: (reason: "cleared" | "blocked") => Promise<boolean | void>;
  /**
   * Native pause and resume. `"provider"` when the provider keeps a paused goal
   * itself and reports the change (Codex). `"held"` when pausing means taking
   * the goal away from the provider and keeping it here (Claude): the
   * controller reports the pause, and arms the goal again to resume.
   */
  pauseNative?: { kind: "provider"; pause: () => Promise<boolean>; resume: () => Promise<boolean> }
    | { kind: "held"; pause: () => Promise<boolean> };
}

type Mode = "idle" | "native" | "emulate" | "advisory";

/**
 * Capability descriptor for providers with no native goal surface. The library
 * emulation engine enforces the goal via a sentinel + continuation loop.
 */
export const EMULATED_GOAL_CAPABILITY: GoalCapability = {
  mechanism: "emulated",
  enforced: true,
  statuses: ["active", "paused", "met", "blocked", "cleared"],
  clears: "manual",
  telemetry: false,
};

function nowIso(): string {
  return new Date().toISOString();
}

async function safeBool(p: Promise<boolean>): Promise<boolean> {
  try {
    return await p;
  } catch {
    return false;
  }
}

/**
 * Provider-agnostic goal engine. Each session constructs one and delegates
 * `setGoal`/`clearGoal`/`getGoal` to it, calls `observe(event)` for every
 * normalized event it dispatches, and `onTurnSettled(result)` whenever a turn
 * resolves. See internal-docs/spec-goals.md §8.
 */
export class GoalController {
  private state: GoalState | null = null;
  private mode: Mode = "idle";
  private sentinel: GoalSentinel | null = null;
  private maxIterations = 12;
  private iterations = 0;
  /** Guards re-entrancy: meta/nested settles during evaluation are ignored. */
  private evaluating = false;
  /** One-shot: skip advancing the loop for the next settle (set on interrupt). */
  private suspendNext = false;
  /** True while a paused goal lives only here, taken away from its provider. */
  private held = false;
  /** The goal the last `setGoal` took over from. Its records can still arrive. */
  private replaced: string | null = null;
  /** The provider has yet to report that goal cleared, which it does without naming it. */
  private expectCleared = false;
  /** Bumped on every set/clear/pause so a stale in-flight loop cancels itself. */
  private generation = 0;

  constructor(private readonly deps: GoalControllerDeps) {}

  getGoal(): GoalState | null {
    return this.state;
  }

  /**
   * True when a non-terminal goal is active. Sessions use this to decide whether
   * to parse + `observe()` native goal events even when the host attached no
   * `onEvent` handler — so `getGoal()` stays accurate without a subscriber.
   */
  isTracking(): boolean {
    return this.state !== null && !isTerminalGoalStatus(this.state.status);
  }

  /**
   * Signal that the active turn was interrupted/aborted by the host. For an
   * emulated goal this pauses the loop for one settle so the interrupt doesn't
   * immediately trigger a fresh continuation turn. The goal stays active; the
   * next normal turn (or a new setGoal) resumes it. clearGoal() abandons it.
   */
  notifyInterrupted(): void {
    if (this.mode === "emulate") this.suspendNext = true;
  }

  /**
   * Restore goal state on resume — reporting only. Use with `goalStateFromEvent`
   * / `latestGoalFromEvents` after reading a resumed session's transcript so
   * `getGoal()` reflects the prior goal. To resume ENFORCEMENT (re-arm the
   * sentinel/loop), call `setGoal` again; hydrate does not restart the loop.
   */
  hydrate(state: GoalState): void {
    // Hydration is historical initialization, never an overwrite. A live
    // parser event or caller-set goal that won the race remains authoritative.
    if (this.state !== null) return;
    this.state = state;
    this.mode = "idle";
  }

  async setGoal(objective: string, options: GoalOptions = {}): Promise<SetGoalResult> {
    if (typeof objective !== "string" || objective.trim() === "") {
      throw new Error("setGoal: objective must be a non-empty string");
    }
    if (objective.length > GOAL_OBJECTIVE_MAX) {
      throw new RangeError(
        `setGoal: objective exceeds ${GOAL_OBJECTIVE_MAX} chars (got ${objective.length}); point the goal at a file instead`,
      );
    }

    const enforce = options.enforce ?? "provider";
    const cap = this.deps.capability;
    const customSentinel = options.sentinel;
    const wantNative = enforce === "provider" && !customSentinel && !!this.deps.armNative;

    // Replace any active goal: the host hears `cleared` for the old one.
    this.replaced = null;
    this.expectCleared = false;
    let takeAway: (() => Promise<boolean>) | null = null;
    // A blocked goal stays with Codex, which can take it up again. Another goal
    // given to Codex takes its place, and one kept here doesn't.
    const leftBlocked = this.state?.status === "blocked" && !wantNative && this.providerOwns() && this.deps.pauseNative?.kind === "provider";
    const old = this.state && (!isTerminalGoalStatus(this.state.status) || leftBlocked) ? this.state : null;
    if (old) {
      const owned = this.providerOwns() && !this.held;
      const native = this.deps.pauseNative;
      let unreported = false;
      if (owned && native?.kind === "held") takeAway = native.pause;
      else if (owned && this.deps.clearNative && !(wantNative && old.objective === objective)) {
        // Codex drops its goal only for another it is given, and would go on
        // working toward this one if the new goal stays here or can't be set.
        const gen = ++this.generation;
        if (!(await this.clearProvider("cleared")).gone) {
          throw new Error("setGoal: the provider didn't confirm it let go of the goal it has, so the new one wasn't set");
        }
        if (gen !== this.generation) return { armed: false, mechanism: this.mechanism() };
        unreported = true;
      }
      if (this.state && (!isTerminalGoalStatus(this.state.status) || leftBlocked)) {
        this.transition({ objective: old.objective, status: "cleared", met: false, enforced: old.enforced, source: "host" });
        this.expectCleared = unreported;
      }
      if (old.objective !== objective) this.replaced = old.objective;
    }

    this.generation++;
    const gen = this.generation;
    this.iterations = 0;
    this.maxIterations = options.maxIterations ?? 12;
    this.sentinel = null;
    this.suspendNext = false;
    this.held = false;

    // Claude would hold the running turn for the old goal, and only then look
    // at the new one. This fails only when Claude can't be reached at all.
    if (takeAway) await takeAway();

    // --- advisory: record only, never gate ---
    if (enforce === "advisory") {
      // The provider isn't told: a goal set on Codex starts work by itself,
      // which is what an advisory goal promises not to do.
      this.mode = "advisory";
      this.transition({
        objective,
        status: "active",
        met: false,
        enforced: false,
        source: "host",
      });
      return { armed: true, mechanism: cap?.mechanism ?? "emulated" };
    }

    // --- native passthrough (default, no custom sentinel) ---
    let turn: SendHandle | undefined;
    if (wantNative) {
      const arm = await this.armNatively(objective, options.message);
      turn = arm.turn;
      if (gen !== this.generation) return { armed: false, mechanism: "emulated", ...(turn ? { turn } : {}) };
      if (arm.armed) {
        this.mode = "native";
        // Native providers emit goal_status through their parser; set optimistic
        // state for immediate getGoal() and let `observe` reconcile. Do NOT
        // dispatch here (the parser is the sole emitter in native mode).
        this.state = {
          objective,
          status: "active",
          met: false,
          enforced: cap?.enforced ?? true,
          source: "host",
          updatedAt: nowIso(),
        };
        return {
          armed: true,
          mechanism: cap?.mechanism === "model-tools" ? "model-tools" : "sentinel",
          ...(turn ? { turn } : {}),
        };
      }
      // Native arm failed → fall through to emulation.
    }

    // --- emulation (forced, custom sentinel, or native fallback) ---
    this.mode = "emulate";
    this.sentinel = customSentinel ?? this.makeDefaultSentinel();
    this.transition({
      objective,
      status: "active",
      met: false,
      enforced: true,
      source: "agentex",
    });
    turn ??= await this.kickoff(objective, options.message);
    return { armed: true, mechanism: "emulated", turn };
  }

  /**
   * Keep the goal but stop working toward it. The running turn isn't touched.
   * Nobody sends the next one until `resumeGoal()`.
   */
  async pauseGoal(): Promise<PauseGoalResult> {
    const goal = this.state;
    if (!goal || goal.status !== "active") return { paused: false };
    const native = this.providerOwns() ? this.deps.pauseNative : undefined;
    // An emulated goal must not move on while the provider is being asked.
    const gen = ++this.generation;
    if (native) {
      const held = native.kind === "held";
      // Set first: the provider reports the goal gone before the call returns.
      this.held = held;
      if (!(await safeBool(native.pause()))) {
        if (gen === this.generation) this.held = false;
        return { paused: false };
      }
      // Replaced, cleared or finished while the provider was asked.
      if (gen !== this.generation || (this.state && isTerminalGoalStatus(this.state.status))) return { paused: false };
      if (!held) {
        // The provider reports it too. This only makes getGoal() immediate.
        this.state = { ...goal, ...this.state, status: "paused", updatedAt: nowIso() };
        return { paused: true };
      }
    }
    this.transition({ ...goal, ...optionalGoalFields(this.state ?? goal), status: "paused", met: false, source: "host" });
    return { paused: true };
  }

  /** Work toward a paused goal again, or give a blocked one another go. */
  async resumeGoal(): Promise<SetGoalResult> {
    const goal = this.state;
    if (!goal || (goal.status !== "paused" && goal.status !== "blocked")) return { armed: false, mechanism: this.mechanism() };
    if (this.mode === "emulate" || (this.mode === "idle" && this.sentinel)) {
      // Blocked or paused here, by this engine: carry on with the same judge.
      this.generation++;
      this.mode = "emulate";
      this.suspendNext = false;
      if (goal.status === "blocked") this.iterations = 0;
      this.transition({ objective: goal.objective, status: "active", met: false, enforced: true, source: "host" });
      return { armed: true, mechanism: "emulated", turn: await this.kickoff(goal.objective) };
    }
    const native = this.deps.pauseNative;
    if (this.mode === "advisory") {
      this.transition({ objective: goal.objective, status: "active", met: false, enforced: false, source: "host" });
      return { armed: true, mechanism: this.mechanism() };
    }
    if (native?.kind === "provider") {
      const gen = ++this.generation;
      // Set first: the provider starts working, and says so, before the call returns.
      this.mode = "native";
      const { blockedReason: _reason, errorMessage: _message, ...rest } = goal;
      this.state = { ...rest, status: "active", updatedAt: nowIso() };
      const resumed = await safeBool(native.resume());
      if (resumed || gen !== this.generation) return { armed: resumed, mechanism: this.mechanism() };
    }
    // Held here, or no longer with the provider: hand it over again.
    this.state = null;
    return this.setGoal(goal.objective);
  }

  /** The provider was sent the goal and turned it down, so nothing works toward it. */
  refuseGoal(message: string): void {
    if (this.mode !== "native" || !this.state || this.state.status !== "active") return;
    this.generation++;
    this.mode = "idle";
    this.transition({
      objective: this.state.objective,
      status: "blocked",
      met: false,
      enforced: this.state.enforced,
      source: "agentex",
      blockedReason: "refused",
      errorMessage: message,
    });
  }

  async clearGoal(options: { reason?: "cleared" | "blocked" } = {}): Promise<ClearGoalResult> {
    // A blocked goal can still be cleared: Codex keeps it, and shows it to the model.
    if (!this.state || (isTerminalGoalStatus(this.state.status) && this.state.status !== "blocked")) {
      return { cleared: false };
    }
    if (this.state.status === "blocked" && options.reason === "blocked") return { cleared: false };
    const reason = options.reason ?? "cleared";
    const objective = this.state.objective;
    const enforced = this.state.enforced;
    // A held goal is already gone from its provider.
    const wasNative = this.providerOwns() && !this.held;
    const mode = this.mode;

    const gen = ++this.generation; // cancel any in-flight emulation loop
    this.expectCleared = false;
    this.mode = "idle";
    this.sentinel = null;
    this.held = false;

    if (wasNative && this.deps.clearNative) {
      const { gone, reported } = await this.clearProvider(reason);
      if (!gone) {
        // Kept as it is, so getGoal() stays true and the host can ask again.
        if (gen === this.generation) this.mode = mode;
        return { cleared: false };
      }
      if (reason === "blocked") {
        // Native providers (e.g. Codex) have no host-asserted "blocked" — their
        // clear emits a `cleared` notification. Emit `blocked` synthetically so
        // the host sees the intended terminal state; the observe terminal-guard
        // then ignores the provider's trailing `cleared`.
        this.transition({
          objective,
          status: "blocked",
          met: false,
          enforced,
          source: "host",
          blockedReason: "needs_input",
        });
      } else if (!reported) {
        this.transition({ objective, status: "cleared", met: false, enforced, source: "host" });
      } else {
        // Cleared: rely on the provider's authoritative `cleared` notification;
        // set optimistic state (no dispatch) so getGoal() is immediate.
        this.state = {
          objective,
          status: "cleared",
          met: false,
          enforced,
          source: "host",
          updatedAt: nowIso(),
        };
      }
      return { cleared: true };
    }

    const fields: NormalizedGoalFields = {
      objective,
      status: reason === "blocked" ? "blocked" : "cleared",
      met: false,
      enforced,
      source: "host",
    };
    if (reason === "blocked") fields.blockedReason = "needs_input";
    this.transition(fields);
    return { cleared: true };
  }

  /**
   * Called by the session for every normalized event it dispatches to the host.
   * In native mode the parser is the source of truth for goal_status; adopt it.
   *
   * Returns false for a record about a goal that is already behind us, which
   * the host must not see: it would take it for news about the current one.
   */
  observe(event: StreamEvent): boolean {
    if (event.type !== "goal_status") return true;
    const current = this.state;
    if (this.replaced !== null && event.objective === this.replaced) return false;
    if (this.expectCleared && event.status === "cleared" && !event.objective) {
      this.expectCleared = false;
      return false;
    }
    if (current) {
      const over = isTerminalGoalStatus(event.status);
      const sameGoal = !event.objective || (event.objective === current.objective
        && (!event.startedAt || !current.startedAt || event.startedAt === current.startedAt));
      if (isTerminalGoalStatus(current.status)) {
        // A late record can't bring a finished goal back, but a genuinely NEW
        // goal counts (the model set another, in other words or later on), and
        // so does a blocked one the provider took up again.
        const unblocked = current.status === "blocked" && current.source !== "host" && event.status === "active";
        if (sameGoal && !unblocked) return over;
      } else if (this.held && sameGoal) {
        // Held here: the provider's records of having it, and of dropping it,
        // are behind us. It can still turn out to have been met, or given up
        // on, just before the pause.
        if (event.status === "active" || event.status === "cleared") return false;
      } else if (over && !sameGoal) {
        // The end of an earlier goal, read after this one began.
        return false;
      }
    }
    let next = goalStateFromEvent(event);
    // Defensive: a provider's terminal event (e.g. Codex `thread/goal/cleared`)
    // may omit the objective. Don't let an empty objective erase the known one.
    if (!next.objective && this.state?.objective) {
      next = { ...next, objective: this.state.objective };
    }
    this.state = next;
    if (isTerminalGoalStatus(next.status)) {
      this.held = false;
      this.mode = "idle";
      this.sentinel = null;
    }
    return true;
  }

  /**
   * Called by the session whenever a turn settles. Only the emulation engine
   * acts here; native/advisory goals are driven by provider events.
   */
  async onTurnSettled(turn: TurnResult): Promise<void> {
    if (this.mode !== "emulate") return;
    if (this.evaluating) return; // ignore the default sentinel's meta-turn + nested settles
    if (this.suspendNext) { this.suspendNext = false; return; } // interrupted → pause one turn
    if (turn.status !== "completed") return; // aborted/timeout/failed/max_* → don't advance
    if (this.state?.status !== "active") return;
    if (!this.sentinel) return;

    const gen = this.generation;
    const objective = this.state.objective;
    this.evaluating = true;
    try {
      const verdict = await runSentinel(this.sentinel, {
        objective,
        lastTurn: turn,
        transcriptPath: this.deps.getTranscriptPath?.() ?? null,
        iterations: this.iterations,
      });
      if (gen !== this.generation) return; // goal replaced/cleared during eval

      if (verdict.met) {
        this.transition({
          objective,
          status: "met",
          met: true,
          enforced: true,
          source: "sentinel",
        });
        this.mode = "idle";
        this.sentinel = null;
        return;
      }

      this.iterations++;
      if (this.iterations >= this.maxIterations) {
        this.transition({
          objective,
          status: "blocked",
          met: false,
          enforced: true,
          source: "agentex",
          blockedReason: "max_iterations",
        });
        // The sentinel stays, so resumeGoal() can carry on with the same judge.
        this.mode = "idle";
        return;
      }

      // Drive one continuation turn. Don't await its result — its own settle
      // re-enters onTurnSettled and continues the loop.
      const nudge = verdict.nudge ?? defaultNudge(objective, this.iterations);
      void this.deps.send(nudge).catch(() => {});
    } catch (error) {
      if (gen !== this.generation) return;
      this.transition({
        objective,
        status: "blocked",
        met: false,
        enforced: true,
        source: "agentex",
        blockedReason: "sentinel_error",
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      this.mode = "idle";
    } finally {
      this.evaluating = false;
    }
  }

  // ---- internals ----

  /** Send the message that starts the work. A goal nobody was told about is not set. */
  private async kickoff(objective: string, message?: string | SessionMessage): Promise<SendHandle> {
    try {
      return await this.deps.send(message ?? buildKickoffMessage(objective));
    } catch (error) {
      if (this.state?.status === "active") {
        this.transition({ objective, status: "cleared", met: false, enforced: this.state.enforced, source: "agentex" });
      }
      this.generation++;
      this.mode = "idle";
      this.sentinel = null;
      throw error;
    }
  }

  private async armNatively(objective: string, message?: string | SessionMessage): Promise<NativeGoalArm> {
    try {
      const arm = await this.deps.armNative!(objective, message);
      return typeof arm === "boolean" ? { armed: arm } : arm;
    } catch {
      return { armed: false };
    }
  }

  /** Have the provider drop its goal. Unless it's `gone`, it may still be working toward it. */
  private async clearProvider(reason: "cleared" | "blocked"): Promise<{ gone: boolean; reported: boolean }> {
    try {
      return { gone: true, reported: (await this.deps.clearNative!(reason)) !== false };
    } catch {
      // It can have dropped the goal, and said so, before its answer was lost.
      return { gone: this.state?.status === "cleared", reported: true };
    }
  }

  /**
   * Whether the provider holds this goal, so that changing it means telling the
   * provider. True as well for a goal read back when a session reopened, or one
   * the model set itself: neither came through `setGoal`.
   */
  private providerOwns(): boolean {
    return this.mode === "native" || (this.mode === "idle" && this.sentinel === null);
  }

  private mechanism(): SetGoalResult["mechanism"] {
    if (this.mode === "emulate" || this.sentinel) return "emulated";
    return this.deps.capability?.mechanism ?? "emulated";
  }

  private makeDefaultSentinel(): GoalSentinel {
    return createDefaultSentinel({
      metaSend: async (message) => {
        const handle = await this.deps.send(message);
        return handle.result;
      },
    });
  }

  /** Build, record, and dispatch a synthetic goal_status transition. */
  private transition(fields: NormalizedGoalFields): void {
    const event = this.buildEvent(fields);
    this.state = goalStateFromEvent(event);
    this.deps.dispatch(event);
  }

  private buildEvent(fields: NormalizedGoalFields): GoalStatusEvent {
    const event: GoalStatusEvent = {
      type: "goal_status",
      objective: fields.objective,
      status: fields.status,
      met: fields.met,
      enforced: fields.enforced,
      source: fields.source,
      timestamp: nowIso(),
      providerType: this.deps.providerType,
      sessionId: this.deps.getSessionId(),
      messageId: null,
      eventId: null,
      turnId: null,
      parentToolCallId: null,
      raw: { synthetic: "goal", ...fields },
      ...optionalGoalFields(fields),
    };
    if (this.mode === "emulate") event.iterations = this.iterations;
    return event;
  }
}
