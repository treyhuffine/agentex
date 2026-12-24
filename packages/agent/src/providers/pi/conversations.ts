import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { access, stat } from "node:fs/promises";
import * as path from "node:path";
import { beforeChange, ControlFailure, nativeRefusal } from "../../control-plane.js";
import { findTurn, nothingBefore, type Conversation, type ConversationAdapter, type ConversationContext, type ConversationTurn } from "../../conversations.js";
import { findBinary } from "../../utils/binary.js";
import { buildEnv, ensurePathInEnv } from "../../utils/env.js";
import { readJsonlLines, record } from "../../utils/jsonl-lines.js";
import { killProcessTree } from "../../utils/process.js";

const DEADLINE_MS = 30_000;

const text = (value: unknown): string => typeof value === "string" ? value : "";

type PiEntry = Record<string, unknown> & { id: string };

function promptText(content: unknown): string | null {
  if (typeof content === "string") return content || null;
  if (!Array.isArray(content)) return null;
  return content.map(record).filter((part) => part?.["type"] === "text").map((part) => text(part?.["text"])).join("\n") || null;
}

/**
 * Pi's session id is the path of its session file, so reading needs no Pi
 * process. Opening one can also write to the file. Entries form a tree, and
 * the conversation is the branch that ends at the newest entry.
 */
async function readPiConversation(sessionId: string): Promise<Conversation & { cwd: string }> {
  const entries = new Map<string, PiEntry>();
  let header: Record<string, unknown> | undefined;
  let last: PiEntry | undefined;
  try {
    for await (const line of readJsonlLines(createReadStream(sessionId))) {
      if (!line.text.trim()) continue;
      let entry: Record<string, unknown> | undefined;
      // A live session may be writing its last line. Pi skips lines it can't read, too.
      try { entry = record(JSON.parse(line.text)); } catch { continue; }
      if (entry?.["type"] === "session") { header ??= entry; continue; }
      if (!entry || !header) continue;
      if (!text(entry["id"])) throw new ControlFailure({ status: "unsupported", reason: "This conversation is in an old Pi format. Open it in Pi once to update it" });
      last = entry as PiEntry;
      entries.set(last.id, last);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new ControlFailure({ status: "rejected", code: "not_found", reason: `Pi has no saved conversation at ${sessionId}` });
  }
  if (!header) throw new ControlFailure({ status: "rejected", code: "not_found", reason: `${sessionId} is not a Pi conversation` });
  const native: PiEntry[] = [];
  const seen = new Set<string>();
  for (let entry = last; entry && !seen.has(entry.id); entry = entries.get(text(entry["parentId"]))) {
    seen.add(entry.id);
    native.unshift(entry);
  }
  const turns: (ConversationTurn & { messageIds: string[] })[] = [];
  for (const entry of native) {
    if (entry["type"] !== "message" && entry["type"] !== "custom_message") continue;
    const message = record(entry["message"]);
    if (message?.["role"] === "user") turns.push({ id: entry.id, prompt: promptText(message["content"]), messageIds: [entry.id] });
    else turns.at(-1)?.messageIds.push(entry.id);
  }
  return { sessionId, turns, complete: true, native, cwd: text(header["cwd"]) };
}

type PiCommand = (type: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** Run a few commands against a Pi process that never prompts the model. */
async function withPi<T>(ctx: ConversationContext, cwd: string, args: string[], run: (command: PiCommand) => Promise<T>): Promise<T> {
  const binary = await findBinary("pi", ctx.config?.command);
  const env = buildEnv(ctx.env);
  ensurePathInEnv(env);
  const proc = spawn(binary.bin, [...binary.prefixArgs, "--mode", "rpc", ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
  const exited = new Promise<void>((resolve) => { proc.once("close", () => resolve()); });
  const pending = new Map<string, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>();
  let ended: Error | null = null;
  const end = (error: Error) => {
    ended ??= error;
    for (const { reject } of pending.values()) reject(ended);
    pending.clear();
  };
  let stderr = "";
  proc.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-2_000); });
  proc.once("error", end);
  proc.once("close", () => end(new Error(stderr.trim() || "Pi stopped before it answered")));
  proc.stdin.on("error", () => { /* "close" explains it */ });
  const deadline = AbortSignal.timeout(DEADLINE_MS);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline;
  const onAbort = () => end(new Error(deadline.aborted ? "Pi did not answer in time" : "Aborted"));
  if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, { once: true });
  void (async () => {
    for await (const line of readJsonlLines(proc.stdout)) {
      let response: Record<string, unknown> | undefined;
      try { response = record(JSON.parse(line.text)); } catch { continue; }
      if (response?.["type"] !== "response") continue;
      const waiting = pending.get(text(response["id"]));
      if (!waiting) continue;
      pending.delete(text(response["id"]));
      if (response["success"] !== false) waiting.resolve(record(response["data"]) ?? {});
      else {
        const reason = text(response["error"]) || "Pi refused the command";
        waiting.reject(/unknown command/i.test(reason) ? new ControlFailure({ status: "unsupported", reason: "This Pi version doesn't have this operation" }) : nativeRefusal(reason));
      }
    }
  })().catch(end);
  let sequence = 0;
  const command: PiCommand = (type, params = {}) => new Promise((resolve, reject) => {
    if (ended) { reject(ended); return; }
    const id = String(++sequence);
    pending.set(id, { resolve, reject });
    proc.stdin.write(`${JSON.stringify({ id, type, ...params })}\n`);
  });
  try {
    return await run(command);
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null) {
      killProcessTree(proc.pid);
      const force = setTimeout(() => killProcessTree(proc.pid!, "SIGKILL"), 1_000);
      await exited;
      clearTimeout(force);
    }
  }
}

async function savedFile(command: PiCommand): Promise<string> {
  const file = text((await command("get_state"))["sessionFile"]);
  if (!file) throw new Error("Pi did not say where it saved the conversation");
  return file;
}

export const piConversations: ConversationAdapter = {
  read: async (sessionId) => {
    const { cwd: _cwd, ...conversation } = await readPiConversation(sessionId);
    return conversation;
  },
  fork: async (sessionId, point, ctx) => {
    const { before, cwd } = await beforeChange(async () => {
      const conversation = await readPiConversation(sessionId);
      const folder = ctx.cwd ?? conversation.cwd;
      // Pi runs in the conversation's folder, which may be gone.
      const cwd = await stat(folder).then((found) => found.isDirectory(), () => false) ? folder : process.cwd();
      if (point.kind === "latest") return { before: undefined, cwd };
      const index = findTurn(conversation, point.turnId);
      if (point.kind === "before_turn" && index === 0) throw nothingBefore();
      // Pi forks before a message, so keeping a turn means stopping at the next one.
      return { before: conversation.turns[point.kind === "before_turn" ? index : index + 1]?.id, cwd };
    });
    const directory = ["--session-dir", path.dirname(sessionId)];
    if (before === undefined) return withPi(ctx, cwd, ["--fork", sessionId, ...directory], savedFile);
    return withPi(ctx, cwd, ["--session", sessionId, ...directory], async (command) => {
      if ((await command("fork", { entryId: before }))["cancelled"] === true) throw nativeRefusal("A Pi extension cancelled the fork");
      // Pi names the file before writing it, and only writes one the agent has answered in.
      const file = await savedFile(command);
      if (await access(file).then(() => true, () => false)) return file;
      throw new ControlFailure({ status: "rejected", code: "invalid_boundary", reason: "Pi only keeps a conversation the agent has answered in, and nothing before this point was answered" });
    });
  },
};
