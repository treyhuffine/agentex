import { afterChange, ControlFailure, ControlGate, createSessionControls, nativeRefusal, stopTaskWith, UNSUPPORTED_CONTROLS, type ControlCapabilities, type LiveConfiguration, type SessionControls } from "../../control-plane.js";
import { checkMessage, unsentTurn, type SessionMessage } from "../../messages.js";
import { record } from "../../utils/jsonl-lines.js";
import { assertNoOutputSchema, withoutOutputSchema } from "../../utils/output-schema.js";
import { observeExecution } from "../../telemetry/integration.js";
import { TelemetryStore } from "../../telemetry/store.js";
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { readFile, writeFile } from "node:fs/promises";
import type {
  AgentSession,
  AgentMode,
  CancelResult,
  ClearGoalResult,
  ExecutionContext,
  ExecutionResult,
  ExecutionStatus,
  GoalOptions,
  GoalState,
  PauseGoalResult,
  StopTaskResult,
  SendHandle,
  SendOptions,
  SessionContext,
  SessionState,
  SetGoalResult,
  StreamEvent,
  TurnResult,
} from "../../types.js";
import { GoalController, EMULATED_GOAL_CAPABILITY } from "../../goals/index.js";
import { buildEnv, ensurePathInEnv } from "../../utils/env.js";
import { uuidv7 } from "../../utils/uuid.js";
import { extractContentText, mapAcpStopReason, mapAcpUpdate } from "./parse.js";

// Type-only SDK imports — erased at runtime so the SDK is only loaded when a
// session is actually created (via the dynamic import in `connect`).
import type {
  Client,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
} from "@agentclientprotocol/sdk";

/**
 * Optional hooks to absorb a specific ACP agent's quirks without forking the
 * base — Paseo's pattern (e.g. Copilot hides a deprecated "autopilot" mode and
 * exposes a synthetic "allow-all"). Keep the base generic; put weirdness here.
 */
export interface AcpTransformers {
  /** Rewrite the discovered mode list (filter, rename, add synthetic modes). */
  modes?: (modes: AgentMode[]) => AgentMode[];
  /** Map a requested mode id to the protocol mode id before `setSessionMode`. */
  modeId?: (modeId: string) => string;
}

/** What `acpProvider` hands a session: how to spawn + drive the agent. */
export interface AcpSessionDeps {
  /** Provider id (used for event `providerType`). */
  provider: string;
  /** Command to spawn: [binary, ...args]. e.g. ["gemini", "--acp"]. */
  command: string[];
  /** Environment overlay. */
  env?: Record<string, string>;
  /** Default mode id applied on session creation. */
  modeId?: string;
  /** Per-agent quirk transformers. */
  transformers?: AcpTransformers;
}

/** The slice of the ACP `ClientSideConnection` surface this session uses. */
interface AcpConnection {
  initialize(params: unknown): Promise<{
    protocolVersion?: number;
    agentCapabilities?: unknown;
    authMethods?: unknown;
  }>;
  newSession(params: unknown): Promise<{ sessionId: string; modes?: unknown; models?: unknown; configOptions?: unknown }>;
  loadSession(params: unknown): Promise<{ modes?: unknown; models?: unknown; configOptions?: unknown }>;
  prompt(params: unknown): Promise<{ stopReason?: string }>;
  cancel(params: unknown): Promise<void>;
  setSessionMode?(params: unknown): Promise<unknown>;
  setSessionConfigOption?(params: unknown): Promise<{ configOptions?: unknown }>;
}

/** Reject if `p` doesn't settle within `ms` — bounds the handshake so a hung
 *  agent binary can't hang connect()/listModes() indefinitely. */
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([p, expired]).finally(() => clearTimeout(timer));
}

/** Resume session id from sessionParams (sessionId / session_id), or null. */
function readAcpResumeId(sp: Record<string, unknown> | null | undefined): string | null {
  if (!sp) return null;
  const id = sp["sessionId"] ?? sp["session_id"];
  return typeof id === "string" && id.length > 0 ? id : null;
}

const ACP_HANDSHAKE_TIMEOUT_MS = 30_000;
const ACP_CONFIGURE_TIMEOUT_MS = 10_000;

/** ACP describes its settings by category. The model comes first, since it can decide what the others offer. */
const CONFIG_CATEGORIES = { model: "model", modeId: "mode", thinking: "thought_level" } as const;
type AcpSetting = keyof typeof CONFIG_CATEGORIES;

/** An option's choices, which an agent may put in groups. */
function configChoices(option: Record<string, unknown>): string[] {
  const choices = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value as unknown[] : []).map((item) => record(item) ?? {});
  return choices(option["options"]).flatMap((item) => Array.isArray(item["options"]) ? choices(item["options"]) : [item]).map((item) => String(item["value"]));
}

interface AcpSdk {
  ndJsonStream(
    output: WritableStream<Uint8Array>,
    input: ReadableStream<Uint8Array>,
  ): unknown;
  ClientSideConnection: new (toClient: (agent: unknown) => Client, stream: unknown) => AcpConnection;
  PROTOCOL_VERSION: number;
}

/** Spawn the agent, run the ACP handshake, and return a connected session. */
export async function createAcpSession(
  deps: AcpSessionDeps,
  ctx: SessionContext,
): Promise<AgentSession> {
  assertNoOutputSchema(deps.provider, ctx.config);
  const session = new AcpSession(deps, ctx);
  await session.connect();
  return session;
}

class AcpSession implements AgentSession {
  private readonly _gate = new ControlGate();
  readonly controls: SessionControls;
  private readonly controlCapabilities: ControlCapabilities = { ...UNSUPPORTED_CONTROLS, terminalStatus: "native", approvalsSurviveRestart: false };
  /** Settings the agent offers, and the modes older agents list on their own. */
  private configOptions: Record<string, unknown>[] = [];
  private modes: string[] = [];
  private endTransport!: () => void;
  private readonly transportEnded = new Promise<void>(resolve => { this.endTransport = resolve; });
  private readonly telemetry = new TelemetryStore("unknown", "unsupported");
  readonly contextUsage = this.telemetry.context;
  readonly rateLimits = this.telemetry.rateLimits;
  private _state: SessionState = "idle";
  private _sessionId: string | null = null;
  private proc: ChildProcess | null = null;
  private connection: AcpConnection | null = null;

  /** A turn is in flight (ACP runs one prompt at a time). */
  private _turnActive = false;
  /** Accumulated assistant text for the current turn → TurnResult.summary. */
  private _turnText = "";
  private _inFlight: Promise<TurnResult> | null = null;
  private _draining = false;
  /** toolCallId → tool name, so tool_call_update can report a name. Cleared per turn. */
  private readonly _toolNames = new Map<string, string>();

  /** Goal engine. ACP agents expose no native goal surface — always emulated. */
  private readonly _goals: GoalController;

  constructor(
    private readonly deps: AcpSessionDeps,
    private readonly ctx: SessionContext,
  ) {
    this.controls = createSessionControls(this, this.controlCapabilities, {
      gate: this._gate,
      reconfigure: (changes) => this.reconfigure(changes),
    });
    this._goals = new GoalController({
      providerType: this.deps.provider,
      capability: EMULATED_GOAL_CAPABILITY,
      getSessionId: () => this._sessionId,
      send: (m) => this.send(m),
      dispatch: (event: StreamEvent) => {
        if (this.ctx.onEvent) void Promise.resolve(this.ctx.onEvent(event)).catch(() => {});
      },
    });
  }

  get sessionId(): string | null {
    return this._sessionId;
  }
  get state(): SessionState {
    return this._state;
  }

  // -------------------------------------------------------------------------
  // Connect — spawn + initialize + newSession
  // -------------------------------------------------------------------------

  /** The SDK leaves a request pending when the agent exits, so every one also watches for that. */
  private protocolOperation<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    return withTimeout(Promise.race([promise, this.transportEnded.then(() => { throw new Error("ACP transport closed"); })]), timeoutMs, label);
  }

  async connect(): Promise<void> {
    const acp = (await import("@agentclientprotocol/sdk")) as unknown as AcpSdk;

    const binary = this.ctx.config?.command ?? this.deps.command[0]!;
    const args = this.deps.command.slice(1);
    const env = buildEnv({ ...this.deps.env, ...this.ctx.env });
    ensurePathInEnv(env);

    const proc = spawn(binary, args, {
      cwd: this.ctx.cwd ?? process.cwd(),
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = proc;
    if (this.ctx.signal) {
      if (this.ctx.signal.aborted) void this.close();
      else this.ctx.signal.addEventListener("abort", () => void this.close(), { once: true });
    }

    proc.stderr?.setEncoding("utf-8");
    proc.stderr?.on("data", (chunk: string) => {
      if (this.ctx.onOutput) {
        try {
          void this.ctx.onOutput("stderr", chunk);
        } catch {
          /* swallow */
        }
      }
    });
    proc.stdout?.on("end", () => {
      this.endTransport();
      this.telemetry.close();
      this._state = "closed";
    });
    proc.on("exit", () => {
      this.endTransport();
      this.telemetry.close();
      if (this._state !== "closed") this._state = "closed";
    });
    // Catch spawn failures (ENOENT, EACCES) — an unhandled 'error' event would
    // otherwise crash the host process.
    proc.on("error", () => {
      this.endTransport();
      this.telemetry.close();
      if (this._state !== "closed") this._state = "closed";
    });

    if (!proc.stdin || !proc.stdout) throw new Error("Failed to open stdio on ACP agent process");

    // fs callbacks do unconfined disk I/O on agent-supplied paths — equivalent to
    // the agent's own filesystem access (it's a local subprocess with the user's
    // privileges), so this isn't a sandbox escape, just coordination.
    try {
      const writable = Writable.toWeb(proc.stdin) as unknown as WritableStream<Uint8Array>;
      const readable = Readable.toWeb(proc.stdout) as unknown as ReadableStream<Uint8Array>;
      const stream = acp.ndJsonStream(writable, readable);

      const client: Client = {
        requestPermission: (params) => this.handlePermission(params),
        sessionUpdate: (params) => this.handleSessionUpdate(params),
        readTextFile: async (params) => {
          const content = await readFile((params as { path: string }).path, "utf-8");
          return { content };
        },
        writeTextFile: async (params) => {
          await writeFile(
            (params as { path: string; content: string }).path,
            (params as { content: string }).content,
            "utf-8",
          );
          return {};
        },
      };

      this.connection = new acp.ClientSideConnection(() => client, stream);

      const initResult = await this.protocolOperation(
        this.connection.initialize({
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
        }),
        ACP_HANDSHAKE_TIMEOUT_MS,
        "acp initialize",
      );
      const agentCaps = (initResult as { agentCapabilities?: { loadSession?: boolean; promptCapabilities?: { image?: boolean } } }).agentCapabilities;
      this.controlCapabilities.resume = agentCaps?.loadSession === true;
      this.controlCapabilities.imageSources = agentCaps?.promptCapabilities?.image === true ? ["base64"] : [];
      const cwd = this.ctx.cwd ?? process.cwd();

      // Resume an existing session when the caller supplied one AND the agent
      // advertises `loadSession`; otherwise start fresh. (ACP `session/load`
      // replays history via notifications, which our turn-isolation gate drops —
      // we want continuity, not a re-emit.) When resume isn't possible the new
      // session id supersedes the caller's, so saved params naturally roll over.
      const resumeId = readAcpResumeId(this.ctx.sessionParams);
      let loaded = false;
      if (resumeId && agentCaps?.loadSession && this.connection.loadSession) {
        try {
          const setup = await this.protocolOperation(
            this.connection.loadSession({ sessionId: resumeId, cwd, mcpServers: [] }),
            ACP_HANDSHAKE_TIMEOUT_MS,
            "acp loadSession",
          );
          this.observeConfiguration(setup);
          this._sessionId = resumeId;
          loaded = true;
        } catch (err) {
          if (this.ctx.onOutput) {
            const reason = err instanceof Error ? err.message : String(err);
            try {
              void this.ctx.onOutput("stderr", `agentex: acp session/load failed for ${resumeId}, starting fresh: ${reason}\n`);
            } catch { /* swallow */ }
          }
        }
      }
      if (!loaded) {
        const res = await this.protocolOperation(
          this.connection.newSession({ cwd, mcpServers: [] }),
          ACP_HANDSHAKE_TIMEOUT_MS,
          "acp newSession",
        );
        this.observeConfiguration(res);
        this._sessionId = typeof res.sessionId === "string" ? res.sessionId : null;
      }

      const requested = this.ctx.config?.modeId ?? this.deps.modeId;
      if (requested && this._sessionId && this.connection.setSessionMode) {
        const modeId = this.deps.transformers?.modeId
          ? this.deps.transformers.modeId(requested)
          : requested;
        try {
          await this.protocolOperation(this.connection.setSessionMode({ sessionId: this._sessionId, modeId }), ACP_HANDSHAKE_TIMEOUT_MS, "acp initial mode");
        } catch {
          /* mode application is best-effort */
        }
      }
    } catch (err) {
      // Spawn/handshake failed — tear down so we don't leak the child process.
      this.telemetry.close();
      this._state = "closed";
      try {
        proc.kill();
      } catch {
        /* ignore */
      }
      throw err;
    }

  }

  // -------------------------------------------------------------------------
  // Client callbacks (agent → us)
  // -------------------------------------------------------------------------

  private async handleSessionUpdate(params: SessionNotification): Promise<void> {
    const update = (params as { update?: unknown }).update as Record<string, unknown> | undefined;
    if (!update) return;
    if (params.sessionId !== this._sessionId && this._sessionId !== null) return;
    if (update["sessionUpdate"] === "config_option_update") { this.observeConfiguration(update); return; }
    // Drop stragglers from a finished/aborted turn (ACP events aren't turn-tagged,
    // so a late update would otherwise be attributed to the next turn).
    if (!this._turnActive && update["sessionUpdate"] !== "usage_update") return;

    const kind = update["sessionUpdate"];
    if (kind === "agent_message_chunk") {
      const text = extractContentText(update["content"]);
      if (text) this._turnText += text;
    }
    // Cache tool names from the initial tool_call so tool_call_update (which often
    // omits `title`) can still report a toolName.
    if (kind === "tool_call") {
      const id = update["toolCallId"];
      const title = update["title"];
      if (typeof id === "string" && typeof title === "string" && title) {
        this._toolNames.set(id, title);
      }
    }

    const event = mapAcpUpdate(update, {
      provider: this.deps.provider,
      sessionId: this._sessionId,
      timestamp: new Date().toISOString(),
    });
    if (event) {
      this.telemetry.observe(event);
      if (event.type === "tool_result" && !event.toolName && event.toolCallId) {
        const cached = this._toolNames.get(event.toolCallId);
        if (cached) event.toolName = cached;
      }
      if (this.ctx.onEvent) {
        try {
          await this.ctx.onEvent(event);
        } catch {
          /* a throwing handler must not break the stream */
        }
      }
    }
  }

  private async handlePermission(
    params: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    const toolCall = ((params as { toolCall?: unknown }).toolCall ?? {}) as Record<string, unknown>;
    const options = (((params as { options?: unknown }).options ?? []) as Array<Record<string, unknown>>);

    const select = (allow: boolean): RequestPermissionResponse => {
      const want = allow ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
      const opt = options.find((o) => want.includes(String(o["kind"]))) ?? options[0];
      if (!opt) return { outcome: { outcome: "cancelled" } } as RequestPermissionResponse;
      return {
        outcome: { outcome: "selected", optionId: String(opt["optionId"]) },
      } as RequestPermissionResponse;
    };

    this._state = "waiting_for_approval";
    const restore = (): void => {
      if (this._state === "waiting_for_approval") this._state = this._turnActive ? "thinking" : "idle";
    };

    if (!this.ctx.onUserInputRequest) {
      const r = select(true);
      restore();
      return r;
    }

    try {
      const result = await this.ctx.onUserInputRequest({
        toolName: String(toolCall["title"] ?? toolCall["kind"] ?? "tool"),
        input: (toolCall["rawInput"] as Record<string, unknown>) ?? toolCall,
        toolUseId: String(toolCall["toolCallId"] ?? ""),
        ...(typeof toolCall["title"] === "string" ? { title: toolCall["title"] as string } : {}),
      });
      const r = select(result.allow);
      restore();
      return r;
    } catch {
      const r = select(false);
      restore();
      return r;
    }
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  private observeConfiguration(setup: { modes?: unknown; configOptions?: unknown }): void {
    if (Array.isArray(setup.configOptions)) this.configOptions = setup.configOptions as Array<Record<string, unknown>>;
    if (setup.modes && typeof setup.modes === "object") {
      const available = (setup.modes as { availableModes?: unknown }).availableModes;
      if (Array.isArray(available)) this.modes = available.map(m => String(m.id));
    }
    const modes = this.modes.length > 0 && this.connection?.setSessionMode !== undefined;
    this.controlCapabilities.restartConfiguration = modes ? ["modeId"] : [];
    this.controlCapabilities.liveConfiguration = (Object.keys(CONFIG_CATEGORIES) as AcpSetting[])
      .filter((setting) => this.configOption(setting) || setting === "modeId" && modes);
  }

  private configOption(setting: AcpSetting): Record<string, unknown> | undefined {
    return this.connection?.setSessionConfigOption && this.configOptions.find((option) => option["category"] === CONFIG_CATEGORIES[setting]);
  }

  private async reconfigure(changes: LiveConfiguration): ReturnType<SessionControls["reconfigure"]> {
    const connection = this.connection!;
    const sessionId = this._sessionId;
    // The agent's own refusal is a JSON-RPC error. Anything else leaves the outcome unknown.
    const ask = <T>(request: Promise<T>): Promise<T> => this.protocolOperation(request, ACP_CONFIGURE_TIMEOUT_MS, "acp configuration").catch((error: unknown) => {
      const refusal = record(error);
      throw typeof refusal?.["code"] === "number" ? nativeRefusal(String(refusal["message"] ?? "The agent refused the change")) : error;
    });
    const settings = (Object.keys(CONFIG_CATEGORIES) as AcpSetting[]).filter((setting) => changes[setting] !== undefined);
    const native = (setting: AcpSetting): string => {
      const chosen = String(changes[setting]);
      return setting === "modeId" ? this.deps.transformers?.modeId?.(chosen) ?? chosen : chosen;
    };
    const check = (setting: AcpSetting): void => {
      const option = this.configOption(setting);
      if ((option ? configChoices(option) : this.modes).includes(native(setting))) return;
      throw new ControlFailure({ status: "rejected", code: "invalid_input", reason: `This agent has no ${setting} "${String(changes[setting])}"` });
    };
    const apply = async (setting: AcpSetting): Promise<void> => {
      check(setting);
      const option = this.configOption(setting);
      if (!option) await ask(connection.setSessionMode!({ sessionId, modeId: native(setting) }));
      // Changing one setting can change another, so the agent answers with all of them.
      else this.observeConfiguration(await ask(connection.setSessionConfigOption!({ sessionId, configId: option["id"], value: native(setting) })));
    };
    // Refuse a bad value before changing anything. A new model may offer other choices, so those wait for it.
    for (const setting of changes.model === undefined ? settings : ["model" as const]) check(setting);
    for (const [index, setting] of settings.entries()) await (index === 0 ? apply(setting) : afterChange(() => apply(setting)));
    // What the agent ended up with, which a later change can have moved.
    const applied: LiveConfiguration = { ...changes };
    for (const setting of settings) {
      const current = this.configOption(setting)?.["currentValue"];
      if (typeof current === "string" && current !== native(setting)) applied[setting] = current;
    }
    return { status: "ok", value: { applied, mode: "live" } };
  }

  async send(input: string | SessionMessage, options?: SendOptions): Promise<SendHandle> {
    const message = checkMessage(input, this.controlCapabilities);
    if (this._gate.busy) await this._gate.settled();
    if (this._state === "closed") throw new Error("Session is closed");
    if (this._draining) throw new Error("Session is draining — no new sends accepted");
    if (this._turnActive) {
      throw new Error("ACP session is busy — a turn is already in progress (concurrentSend not supported)");
    }
    if (options?.signal?.aborted) return { uuid: uuidv7(), result: Promise.resolve(unsentTurn()) };

    const uuid = uuidv7();
    this._turnActive = true;
    this._turnText = "";
    this._toolNames.clear();
    this._state = "thinking";

    const result = this.runPrompt(message, options);
    this._inFlight = result;
    // Advance any emulated goal loop once the turn settles (runPrompt calls
    // finishTurn before resolving, so the session is idle by then).
    void result.then((r) => this._goals.onTurnSettled(r)).catch(() => {});
    return { uuid, result };
  }

  private finishTurn(): void {
    this._turnActive = false;
    this._inFlight = null;
    if (this._state !== "closed") this._state = "idle";
  }

  private async runPrompt(message: SessionMessage, options?: SendOptions): Promise<TurnResult> {
    const sessionId = this._sessionId;
    if (!this.connection || !sessionId) {
      this.finishTurn();
      return {
        summary: null,
        costUsd: null,
        status: "failed",
        errorCode: "not_initialized",
        errorMessage: "ACP session is not initialized",
      };
    }

    const timeoutSec = options?.timeoutSec ?? this.ctx.config?.timeoutSec;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const prompt = message.content.flatMap((part): Record<string, unknown>[] => part.type === "text" ? [{ type: "text", text: part.text }]
      : part.source.type === "base64" ? [{ type: "image", data: part.source.data, mimeType: part.source.mediaType }] : []);
    const promptP = Promise.race([this.connection.prompt({ sessionId, prompt }), this.transportEnded.then(() => { throw new Error("ACP transport closed during prompt"); })])
      .then((res) => ({ ok: true as const, res }))
      .catch((err: unknown) => ({
        ok: false as const,
        error: err instanceof Error ? err.message : String(err),
      }));

    const guards: Promise<"timeout" | "aborted">[] = [];
    if (timeoutSec && timeoutSec > 0) {
      guards.push(
        new Promise((resolve) => {
          timer = setTimeout(() => resolve("timeout"), timeoutSec * 1000);
        }),
      );
    }
    if (options?.signal) {
      guards.push(
        new Promise((resolve) =>
          options.signal!.addEventListener("abort", () => resolve("aborted"), { once: true }),
        ),
      );
    }

    const outcome = await Promise.race([promptP.then(() => "prompt" as const), ...guards]);
    if (timer) clearTimeout(timer);

    if (outcome === "timeout" || outcome === "aborted") {
      try {
        await this.interrupt();
      } catch {
        /* best effort */
      }
      // Drain the cancelled turn before finishing: ACP guarantees the agent
      // flushes any pending session/update notifications and then resolves the
      // prompt as cancelled. Awaiting it (bounded) keeps those stragglers inside
      // THIS turn's window so they can't bleed into the next turn's text/events.
      const summaryBeforeDrain = this._turnText;
      await Promise.race([
        promptP,
        new Promise<void>((resolve) => setTimeout(resolve, 2000)),
      ]);
      this.finishTurn();
      return {
        summary: (this._turnText || summaryBeforeDrain) || null,
        costUsd: null,
        status: outcome,
        errorCode: outcome,
        errorMessage: outcome === "timeout" ? "Turn exceeded its timeout" : "Turn aborted",
      };
    }

    const settled = await promptP;
    this.finishTurn();
    if (!settled.ok) {
      return {
        summary: this._turnText || null,
        costUsd: null,
        status: "failed",
        errorCode: "prompt_error",
        errorMessage: settled.error,
      };
    }
    return {
      summary: this._turnText || null,
      costUsd: null,
      status: mapAcpStopReason(settled.res?.stopReason),
      errorCode: null,
      errorMessage: null,
    };
  }

  async cancel(_uuid: string): Promise<CancelResult> {
    // ACP has no per-queued-message cancel — only whole-turn cancel via interrupt().
    return { cancelled: false };
  }

  setGoal(objective: string, options?: GoalOptions): Promise<SetGoalResult> {
    return this._goals.setGoal(objective, options);
  }

  pauseGoal(): Promise<PauseGoalResult> {
    return this._goals.pauseGoal();
  }

  resumeGoal(): Promise<SetGoalResult> {
    return this._goals.resumeGoal();
  }

  clearGoal(options?: { reason?: "cleared" | "blocked" }): Promise<ClearGoalResult> {
    return this._goals.clearGoal(options);
  }

  getGoal(): GoalState | null {
    return this._goals.getGoal();
  }

  stopTask(taskId: string): Promise<StopTaskResult> {
    return stopTaskWith(this.controls, taskId);
  }

  async interrupt(): Promise<void> {
    if (this.connection && this._sessionId) {
      try {
        await this.connection.cancel({ sessionId: this._sessionId });
      } catch {
        /* best effort */
      }
    }
  }

  async drain(): Promise<void> {
    this._draining = true;
    const inFlight = this._inFlight;
    if (inFlight) {
      try {
        await inFlight;
      } catch {
        /* ignore */
      }
    }
    await this.close();
  }

  async close(): Promise<void> {
    this.endTransport();
    this.telemetry.close();
    this._state = "closed";
    const proc = this.proc;
    this.proc = null;
    if (proc && !proc.killed) {
      try {
        proc.kill();
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Discover an ACP agent's available modes by spawning it, running the
 * handshake, creating a throwaway session, reading the advertised modes, and
 * closing. Returns [] on any failure (modes are advisory).
 */
export async function listAcpModes(deps: AcpSessionDeps, ctx?: SessionContext): Promise<AgentMode[]> {
  let proc: ChildProcess | null = null;
  try {
    const acp = (await import("@agentclientprotocol/sdk")) as unknown as AcpSdk;
    const binary = ctx?.config?.command ?? deps.command[0]!;
    const args = deps.command.slice(1);
    const env = buildEnv({ ...deps.env, ...ctx?.env });
    ensurePathInEnv(env);
    proc = spawn(binary, args, {
      cwd: ctx?.cwd ?? process.cwd(),
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    // Swallow spawn errors so they don't surface as an unhandled 'error' crash.
    proc.on("error", () => {});
    if (!proc.stdin || !proc.stdout) return [];
    const writable = Writable.toWeb(proc.stdin) as unknown as WritableStream<Uint8Array>;
    const readable = Readable.toWeb(proc.stdout) as unknown as ReadableStream<Uint8Array>;
    const stream = acp.ndJsonStream(writable, readable);
    const client: Client = {
      requestPermission: async () => ({ outcome: { outcome: "cancelled" } }) as RequestPermissionResponse,
      sessionUpdate: async () => {},
    };
    const connection = new acp.ClientSideConnection(() => client, stream);
    await withTimeout(
      connection.initialize({
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      }),
      ACP_HANDSHAKE_TIMEOUT_MS,
      "acp initialize (listModes)",
    );
    const res = await withTimeout(
      connection.newSession({ cwd: ctx?.cwd ?? process.cwd(), mcpServers: [] }),
      ACP_HANDSHAKE_TIMEOUT_MS,
      "acp newSession (listModes)",
    );
    const modes = parseAcpModes(res.modes);
    return deps.transformers?.modes ? deps.transformers.modes(modes) : modes;
  } catch {
    return [];
  } finally {
    // Always tear down the throwaway process — initialize/newSession can throw
    // (agent doesn't speak ACP, handshake mismatch) and would otherwise leak it.
    if (proc && !proc.killed) {
      try {
        proc.kill();
      } catch {
        /* ignore */
      }
    }
  }
}

/** Parse an ACP `SessionModeState` (`{ currentModeId, availableModes }`) into AgentMode[]. */
export function parseAcpModes(modeState: unknown): AgentMode[] {
  if (!modeState || typeof modeState !== "object") return [];
  const available = (modeState as Record<string, unknown>)["availableModes"];
  if (!Array.isArray(available)) return [];
  const out: AgentMode[] = [];
  for (const m of available) {
    if (!m || typeof m !== "object") continue;
    const r = m as Record<string, unknown>;
    const id = typeof r["id"] === "string" ? r["id"] : "";
    if (!id) continue;
    out.push({
      id,
      name: typeof r["name"] === "string" ? r["name"] : id,
      ...(typeof r["description"] === "string" ? { description: r["description"] } : {}),
    });
  }
  return out;
}

/** Map a session `TurnResult.status` to the one-shot `ExecutionStatus`. */
function mapTurnStatus(status: TurnResult["status"]): ExecutionStatus {
  switch (status) {
    case "completed":
    case "max_turns":
    case "max_budget":
      return "completed";
    case "failed":
      return "failed";
    case "aborted":
      return "aborted";
    case "timeout":
      return "timeout";
    default:
      return "completed";
  }
}

/**
 * One-shot ACP execute: open a session, send the prompt, await the turn, close.
 * Lives here (not `index.ts`) so `index.ts` stays a light leaf — this and the
 * session machinery load only when an ACP provider is actually invoked
 * (spec §5.1).
 */
export function runAcpExecute(deps: AcpSessionDeps, ctx: ExecutionContext): Promise<ExecutionResult> {
  return observeExecution(ctx, { context: true, rates: false }, (context) => withoutOutputSchema(deps.provider, context, (run) => runAcpExecuteInner(deps, run)));
}

async function runAcpExecuteInner(deps: AcpSessionDeps, ctx: ExecutionContext): Promise<ExecutionResult> {
  const runId = ctx.runId ?? uuidv7();
  const startedAt = new Date().toISOString();
  const startMs = Date.now();
  const model = ctx.model ?? ctx.config?.model ?? null;

  const sessionCtx: SessionContext = {
    ...(ctx.cwd !== undefined ? { cwd: ctx.cwd } : {}),
    ...(ctx.env !== undefined ? { env: ctx.env } : {}),
    ...(ctx.config !== undefined ? { config: ctx.config } : {}),
    ...(ctx.onEvent ? { onEvent: ctx.onEvent } : {}),
    ...(ctx.onOutput ? { onOutput: ctx.onOutput } : {}),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  };

  const base = {
    runId,
    startedAt,
    signal: null as string | null,
    model,
    summary: null as string | null,
    sessionParams: null as Record<string, unknown> | null,
    sessionDisplayId: null as string | null,
    clearSession: false,
    billingType: null,
  };

  let session: AgentSession | null = null;
  try {
    session = await createAcpSession(deps, sessionCtx);
    const handle = await session.send(ctx.prompt, {
      ...(ctx.config?.timeoutSec ? { timeoutSec: ctx.config.timeoutSec } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    const turn = await handle.result;
    const sessionId = session.sessionId;
    await session.close();
    return {
      ...base,
      completedAt: new Date().toISOString(),
      durationMs: Date.now() - startMs,
      exitCode: turn.status === "completed" ? 0 : 1,
      status: mapTurnStatus(turn.status),
      errorMessage: turn.errorMessage,
      errorCode: turn.errorCode,
      summary: turn.summary,
      ...(turn.usage ? { usage: turn.usage as ExecutionResult["usage"] } : {}),
      costUsd: turn.costUsd,
      sessionParams: sessionId ? { sessionId } : null,
      sessionDisplayId: sessionId,
    };
  } catch (err) {
    if (session) {
      try {
        await session.close();
      } catch {
        /* ignore */
      }
    }
    return {
      ...base,
      completedAt: new Date().toISOString(),
      durationMs: Date.now() - startMs,
      exitCode: 1,
      signal: null,
      status: "failed",
      errorMessage: err instanceof Error ? err.message : String(err),
      errorCode: "acp_error",
      costUsd: null,
    };
  }
}
