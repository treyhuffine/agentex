import { resolve } from "node:path";
import { ControlFailure, controlFailureResult, nativeRefusal } from "../../control-plane.js";
import { findTurn, nothingBefore, type Conversation, type ConversationAdapter, type ConversationContext, type ConversationTurn } from "../../conversations.js";
import { normalizeCodexGoalStatus } from "../../goals/normalize.js";
import { NativeTelemetryError, NativeTelemetryRpc } from "../../telemetry/native-rpc.js";
import { findBinary } from "../../utils/binary.js";
import { translateEndpoint } from "../../utils/endpoint.js";
import { buildEnv, ensurePathInEnv } from "../../utils/env.js";
import { record } from "../../utils/jsonl-lines.js";
import { codexControlProfile, codexRefusal, codexVersion, type CodexControlProfile } from "./controls.js";
import { splitCodexExtraArgs } from "./mcp.js";

export type CodexRequest = (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;

const PAGE_SIZE = 100;
const MAX_PAGES = 1000;
const DEADLINE_MS = 30_000;

const list = (value: unknown): unknown[] | null => Array.isArray(value) ? value : null;
const text = (value: unknown): string => typeof value === "string" ? value : "";

function toTurn(native: unknown): ConversationTurn {
  const turn = record(native);
  const id = text(turn?.["id"]);
  if (!id) throw new Error("Codex returned a turn without an id");
  const items = (list(turn?.["items"]) ?? []).map(record);
  // A steered turn has several. The first is what started it.
  const asked = items.find((item) => item?.["type"] === "userMessage");
  const prompt = (list(asked?.["content"]) ?? []).map(record).filter((part) => part?.["type"] === "text").map((part) => text(part?.["text"])).join("\n");
  return { id, prompt: prompt || null, messageIds: items.map((item) => text(item?.["id"])).filter(Boolean) };
}

/** Read a thread through any app-server connection, live or short-lived. */
export async function readCodexConversation(request: CodexRequest, threadId: string, itemsView: "full" | "notLoaded" = "full"): Promise<Conversation & { thread: Record<string, unknown> }> {
  const thread = record((await request("thread/read", { threadId, includeTurns: false }))["thread"]) ?? {};
  if (thread["id"] !== threadId) throw new Error("Codex returned another thread");
  const native: unknown[] = [];
  let complete = true;
  if (thread["historyMode"] === "legacy") {
    const full = record((await request("thread/read", { threadId, includeTurns: true }))["thread"]);
    const turns = list(full?.["turns"]);
    if (full?.["id"] !== threadId || !turns) throw new Error("Codex returned an invalid thread");
    native.push(...turns);
  } else if (thread["historyMode"] === "paginated") {
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const page: Record<string, unknown> = await request("thread/turns/list", { threadId, sortDirection: "asc", itemsView, limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) });
      const turns = list(page["data"]);
      if (!turns || !("nextCursor" in page)) throw new Error("Codex returned an invalid page of turns");
      native.push(...turns);
      if (turns.some((turn) => record(turn)?.["itemsView"] !== itemsView)) complete = false;
      cursor = text(page["nextCursor"]) || null;
      if (cursor && seen.has(cursor)) throw new Error("Codex repeated a page of turns");
      if (cursor) seen.add(cursor);
    } while (cursor && seen.size < MAX_PAGES);
    if (cursor) complete = false;
  } else {
    throw new ControlFailure({ status: "unsupported", reason: "This Codex version does not say how it stores history" });
  }
  return { sessionId: threadId, turns: native.map(toTurn), complete, native, thread };
}

/**
 * Open a short-lived app-server for one operation. A live session keeps its
 * thread to itself, so forking inside its process would leave the fork locked
 * to that process too.
 */
async function withAppServer<T>(ctx: ConversationContext, run: (request: CodexRequest, profile: CodexControlProfile) => Promise<T>): Promise<T> {
  const cwd = resolve(ctx.cwd ?? process.cwd());
  const env = buildEnv(ctx.env);
  ensurePathInEnv(env);
  const endpoint = translateEndpoint("codex", ctx.config?.endpoint);
  Object.assign(env, endpoint.env);
  for (const key of endpoint.unset) delete env[key];
  const binary = await findBinary("codex", ctx.config?.command);
  const { configArgs } = splitCodexExtraArgs(ctx.config?.extraArgs);
  const deadline = AbortSignal.timeout(DEADLINE_MS);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline;
  const rpc = new NativeTelemetryRpc(binary.bin, [...binary.prefixArgs, ...endpoint.args, ...configArgs, "app-server"], cwd, env, "codex", signal, { explainRefusals: true });
  const request: CodexRequest = async (method, params) => {
    try { return await rpc.request(method, params); }
    catch (error) {
      if (error instanceof NativeTelemetryError) {
        if (error.kind === "refused") throw codexRefusal(error.message, error.code);
        throw new Error(error.kind === "timeout" || deadline.aborted ? `Codex ${method} timed out` : error.kind === "aborted" ? "Aborted" : "Codex app-server stopped before it answered");
      }
      throw error;
    }
  };
  try {
    const version = codexVersion(await request("initialize", { clientInfo: { name: "agentex", version: "1.0.0" }, capabilities: { experimentalApi: true } }));
    if (!version) throw new ControlFailure({ status: "unsupported", reason: "This Codex transport does not report its version" });
    return await run(request, await codexControlProfile(binary, version, cwd, env));
  } finally { await rpc.close(); }
}

/** Codex's own words for goals turned off in its settings. */
const GOALS_OFF = /goals? (?:feature )?(?:is|are) (?:disabled|not enabled)/i;

const tooOld = () => new ControlFailure({ status: "unsupported", reason: "This Codex version can't do that with a saved conversation. Update the Codex CLI" });

export const codexConversations: ConversationAdapter = {
  read: (sessionId, ctx) => withAppServer(ctx, async (request, { conversations }) => {
    if (!conversations.read) throw tooOld();
    const { thread: _thread, ...conversation } = await readCodexConversation(request, sessionId);
    return conversation;
  }),
  fork: (sessionId, point, ctx) => withAppServer(ctx, async (request, { conversations }) => {
    if (!conversations.forkLatest || point.kind !== "latest" && !conversations.forkTurn) throw tooOld();
    let cwd = ctx.cwd;
    let lastTurnId: string | undefined;
    if (point.kind === "latest") {
      cwd ??= text(record((await request("thread/read", { threadId: sessionId, includeTurns: false }))["thread"])?.["cwd"]) || undefined;
    } else {
      const conversation = await readCodexConversation(request, sessionId, "notLoaded");
      const last = findTurn(conversation, point.turnId) - (point.kind === "before_turn" ? 1 : 0);
      if (last < 0) throw nothingBefore();
      lastTurnId = conversation.turns[last]!.id;
      cwd ??= text(conversation.thread["cwd"]) || undefined;
    }
    if (!conversations.deferGoalContinuation) {
      // Unless Codex says there's no goal, or that it has no goals at all, there
      // may be one, and the copy would start on it.
      const saved = await request("thread/goal/get", { threadId: sessionId }).catch((error: unknown): Record<string, unknown> => {
        if (error instanceof ControlFailure && (error.result.status === "unsupported" || GOALS_OFF.test(error.message))) return { goal: null };
        throw new ControlFailure(controlFailureResult(error, false));
      });
      const goal = record(saved["goal"]);
      if (!goal && saved["goal"] !== null) throw nativeRefusal("Codex didn't say whether the conversation has a goal");
      if (goal && normalizeCodexGoalStatus(text(goal["status"])).status === "active") throw new ControlFailure({ status: "unsupported", reason: "This Codex version would start working on the goal as soon as it's forked" });
    }
    const forked = await request("thread/fork", {
      threadId: sessionId, excludeTurns: true,
      ...(cwd ? { cwd } : {}), ...(lastTurnId ? { lastTurnId } : {}),
      ...(conversations.deferGoalContinuation ? { deferGoalContinuation: true } : {}),
    });
    return text(record(forked["thread"])?.["id"]);
  }),
};
