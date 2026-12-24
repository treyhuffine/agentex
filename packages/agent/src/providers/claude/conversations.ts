import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { ControlFailure } from "../../control-plane.js";
import { findTurn, nothingBefore, type Conversation, type ConversationAdapter, type ConversationContext } from "../../conversations.js";
import { buildEnv } from "../../utils/env.js";
import { record } from "../../utils/jsonl-lines.js";

// The Agent SDK's history functions neither start Claude nor run the model. They
// read the caller's environment though, so a child process carries this
// conversation's own, which keeps hosts with several accounts from mixing them.
const WORKER = `
let input = "";
for await (const chunk of process.stdin) input += chunk;
const answer = (value) => process.stdout.write(JSON.stringify(value));
try {
  const { moduleUrl, method, sessionId, options } = JSON.parse(input);
  const sdk = await import(moduleUrl);
  if (typeof sdk[method] !== "function") answer({ missing: true });
  else answer({ value: await sdk[method](sessionId, options) });
} catch (error) {
  answer({ error: error instanceof Error ? error.message : String(error) });
}
`;

const DEADLINE_MS = 30_000;
const MAX_BYTES = 64 * 1024 * 1024;

/** Where the optional Agent SDK is installed, or null. */
export function claudeAgentSdkUrl(): string | null {
  try { return pathToFileURL(createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk")).href; }
  catch { return null; }
}

/** @internal Exported to test deadlines and environment isolation. */
export function runClaudeHistory(
  ctx: ConversationContext,
  moduleUrl: string,
  method: "forkSession" | "getSessionMessages",
  sessionId: string,
  options: Record<string, unknown>,
  timeoutMs = DEADLINE_MS,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", WORKER], {
      cwd: ctx.cwd ?? process.cwd(), env: buildEnv(ctx.env), stdio: ["pipe", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", abort);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      settle();
    };
    const fail = (error: Error) => finish(() => reject(error));
    const abort = () => fail(new Error("Aborted"));
    const timer = setTimeout(() => fail(new Error(`Claude ${method} timed out`)), timeoutMs);
    timer.unref();
    ctx.signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      bytes += chunk.byteLength;
      if (bytes > MAX_BYTES) fail(new Error("This Claude conversation is over the 64 MiB read limit"));
    });
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.on("close", () => {
      let answer: Message;
      try { answer = record(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { /* Reported below. */ }
      if (answer && "value" in answer) return finish(() => resolve(answer["value"]));
      if (answer?.["missing"]) return fail(new ControlFailure({ status: "unsupported", reason: `The installed @anthropic-ai/claude-agent-sdk has no ${method}. Update it` }));
      const reason = typeof answer?.["error"] === "string" ? answer["error"] : "The Claude history worker stopped before it answered";
      fail(/session.*not found|invalid session ?id/i.test(reason) ? noConversation(sessionId) : new Error(reason));
    });
    child.stdin.end(JSON.stringify({ moduleUrl, method, sessionId, options }));
  });
}

const noConversation = (sessionId: string) => new ControlFailure({ status: "rejected", code: "not_found", reason: `Claude has no saved conversation ${sessionId}` });

const tag = (text: string, name: string) => text.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1]?.trim() ?? "";
/** What Claude writes as a user message that no person sent. */
const NOT_A_PROMPT = /^(?:\[Request interrupted by user|<(?:local-command-|bash-|task-notification)|This session is being continued from a previous conversation)/;

type Message = Record<string, unknown> | undefined;

function textOf(message: Message): string {
  const content = record(message?.["message"])?.["content"];
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map(record).filter((block) => block?.["type"] === "text").map((block) => String(block?.["text"] ?? "")).join("\n") : "";
}

const isSummary = (message: Message): boolean => message?.["type"] === "user"
  && (message["isCompactSummary"] === true || /^This session is being continued from a previous conversation/.test(textOf(message)));

/** The prompt when a person sent this message, `null` for one without text, and `undefined` otherwise. */
function promptOf(message: Message, next: Message): string | null | undefined {
  if (message?.["type"] !== "user" || message["parent_tool_use_id"] != null || message["is_meta"] === true || message["isMeta"] === true || isSummary(message)) return undefined;
  const content = record(message["message"])?.["content"];
  const blocks = Array.isArray(content) ? content.map(record) : [];
  if (blocks.some((block) => block?.["type"] === "tool_result")) return undefined;
  const text = textOf(message).replace(/^(?:\s*<system-reminder>[\s\S]*?<\/system-reminder>)+/, "").trim();
  if (!text) return blocks.some((block) => block?.["type"] !== "text") ? null : undefined;
  if (NOT_A_PROMPT.test(text)) return undefined;
  if (/^<command-(?:name|message)>/.test(text)) {
    // A command Claude answers itself, like /compact, starts no turn.
    if (message["isCompletedLocalCommand"] === true || /^\s*<local-command-/.test(textOf(next))) return undefined;
    return [tag(text, "command-name"), tag(text, "command-args")].filter(Boolean).join(" ");
  }
  return text;
}

/** Group Claude's messages into turns. What comes before the first prompt, such as a
 *  compaction summary, belongs to none of them and is only in `native`. */
export function claudeConversation(sessionId: string, native: readonly unknown[]): Conversation {
  const messages = native.map(record);
  const turns: { id: string; prompt: string | null; messageIds: string[] }[] = [];
  messages.forEach((message, index) => {
    const id = message?.["uuid"];
    if (typeof id !== "string" || !id) throw new Error("Claude returned a message without an id");
    const prompt = promptOf(message, messages[index + 1]);
    if (prompt !== undefined) turns.push({ id, prompt, messageIds: [id] });
    else turns.at(-1)?.messageIds.push(id);
  });
  // After compacting, Claude only follows the conversation back to the summary.
  return { sessionId, turns, complete: !messages.some(isSummary), native };
}

function sdkFor(): string {
  const url = claudeAgentSdkUrl();
  if (!url) throw new ControlFailure({ status: "unsupported", reason: "Reading and forking Claude conversations needs the optional package @anthropic-ai/claude-agent-sdk" });
  return url;
}

/** @internal `moduleUrl` is a parameter so tests can stand in for the SDK. */
export function claudeConversationsWith(sdkUrl: () => string): ConversationAdapter {
  // Without a folder the SDK looks through every project.
  const folder = (ctx: ConversationContext) => ctx.cwd ? { dir: ctx.cwd } : {};
  const read = async (sessionId: string, ctx: ConversationContext): Promise<Conversation> => {
    const messages = await runClaudeHistory(ctx, sdkUrl(), "getSessionMessages", sessionId, { ...folder(ctx), includeSystemMessages: true });
    if (!Array.isArray(messages)) throw new Error("Claude returned an invalid conversation");
    // The SDK answers a conversation it can't find with an empty one.
    if (messages.length === 0) throw noConversation(sessionId);
    return claudeConversation(sessionId, messages);
  };
  return {
    read,
    async fork(sessionId, point, ctx) {
      let upToMessageId: string | undefined;
      if (point.kind !== "latest") {
        const conversation = await read(sessionId, ctx);
        const messages = conversation.native.map(record);
        const turn = findTurn(conversation, point.turnId) + (point.kind === "after_turn" ? 1 : 0);
        const next = conversation.turns[turn]?.id;
        const end = next ? messages.findIndex((message) => message?.["uuid"] === next) : messages.length;
        upToMessageId = messages.slice(0, end).filter((message) => message?.["type"] !== "system").at(-1)?.["uuid"] as string | undefined;
        if (!upToMessageId) throw nothingBefore();
      }
      const forked = record(await runClaudeHistory(ctx, sdkUrl(), "forkSession", sessionId, { ...folder(ctx), ...(upToMessageId ? { upToMessageId } : {}) }));
      return typeof forked?.["sessionId"] === "string" ? forked["sessionId"] : "";
    },
  };
}

export const claudeConversations = claudeConversationsWith(sdkFor);
