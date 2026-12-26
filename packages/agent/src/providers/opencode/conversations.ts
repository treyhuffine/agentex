import { beforeChange, ControlFailure } from "../../control-plane.js";
import { findTurn, nothingBefore, type Conversation, type ConversationAdapter, type ConversationContext, type ConversationTurn } from "../../conversations.js";
import { openCodeRequest, readOpenCodeFeatures, type OpenCodeRequest } from "./controls.js";
import { acquireOpenCodeRuntime } from "./runtime.js";
import { rec, serverApiVersion, v2DataRecord } from "./v2.js";

const PAGE_SIZE = 100;
const MAX_PAGES = 1000;
const DEADLINE_MS = 30_000;

const text = (value: unknown): string => typeof value === "string" ? value : "";

export const openCodeSessionPath = (v2: boolean, sessionId: string): string =>
  `${v2 ? "/api/session" : "/session"}/${encodeURIComponent(sessionId)}`;

/** OpenCode writes some user messages itself, such as a compaction request or a
 *  subagent's result. Those continue the turn they're in. */
function asked(message: Record<string, unknown>, v2: boolean): { prompt: string | null } | null {
  if (v2) return message["type"] === "user" ? { prompt: text(message["text"]) || null } : null;
  if (rec(message["info"])["role"] !== "user" || !Array.isArray(message["parts"])) return null;
  const parts = message["parts"].map(rec).filter((part) => (part["type"] === "text" || part["type"] === "file") && part["synthetic"] !== true);
  if (parts.length === 0) return null;
  return { prompt: parts.filter((part) => part["type"] === "text").map((part) => text(part["text"])).join("\n") || null };
}

/** Read a conversation from either API version, oldest first. */
export async function readOpenCodeConversation(request: OpenCodeRequest, v2: boolean, sessionId: string): Promise<Conversation> {
  const path = `${openCodeSessionPath(v2, sessionId)}/message`;
  let native: unknown[] = [];
  let complete = true;
  if (!v2) {
    // Without a limit, OpenCode 1 answers with every message.
    const messages = await request(path);
    if (!Array.isArray(messages)) throw new Error("OpenCode returned invalid messages");
    native = messages;
  } else {
    const seen = new Set<string>();
    let query = "order=asc";
    for (;;) {
      const page = rec(await request(`${path}?limit=${PAGE_SIZE}&${query}`));
      if (!Array.isArray(page["data"])) throw new Error("OpenCode returned an invalid page of messages");
      native.push(...page["data"]);
      const next = text(rec(page["cursor"])["next"]);
      // The last page has a cursor too, for messages that arrive later. An empty one is the end.
      if (!next || page["data"].length === 0) break;
      if (seen.has(next)) throw new Error("OpenCode repeated a page of messages");
      seen.add(next);
      if (seen.size >= MAX_PAGES) { complete = false; break; }
      query = `cursor=${encodeURIComponent(next)}`;
    }
  }
  const turns: (ConversationTurn & { messageIds: string[] })[] = [];
  for (const raw of native) {
    const message = rec(raw);
    const id = text(v2 ? message["id"] : rec(message["info"])["id"]);
    if (!id) throw new Error("OpenCode returned a message without an id");
    const start = asked(message, v2);
    if (start) turns.push({ id, prompt: start.prompt, messageIds: [id] });
    else turns.at(-1)?.messageIds.push(id);
  }
  return { sessionId, turns, complete, native };
}

async function withServer<T>(ctx: ConversationContext, run: (request: OpenCodeRequest, v2: boolean, forkAtTurn: () => Promise<boolean>) => Promise<T>): Promise<T> {
  // Starting a server has its own limits, so the deadline covers the requests only.
  const { server } = await beforeChange(() => acquireOpenCodeRuntime(ctx));
  try {
    const deadline = AbortSignal.timeout(DEADLINE_MS);
    const v2 = serverApiVersion(server) === 2;
    return await run(openCodeRequest(server.client, ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline), v2,
      async () => (await readOpenCodeFeatures(server.client, v2)).forkAtTurn);
  } finally { server.release(); }
}

export const openCodeConversations: ConversationAdapter = {
  read: (sessionId, ctx) => withServer(ctx, (request, v2) => readOpenCodeConversation(request, v2, sessionId)),
  fork: (sessionId, point, ctx) => withServer(ctx, async (request, v2, forkAtTurn) => {
    const path = openCodeSessionPath(v2, sessionId);
    const { before, folder } = await beforeChange(async () => {
      let before: string | undefined;
      if (point.kind !== "latest") {
        // OpenCode 1 answers an unknown message by copying everything, so the turn is always checked first.
        const conversation = await readOpenCodeConversation(request, v2, sessionId);
        const index = findTurn(conversation, point.turnId);
        if (point.kind === "before_turn" && index === 0) throw nothingBefore();
        // OpenCode forks before a message, so keeping a turn means stopping at the next one.
        before = conversation.turns[point.kind === "before_turn" ? index : index + 1]?.id;
        if (before && !await forkAtTurn()) throw new ControlFailure({ status: "unsupported", reason: "This OpenCode version can only copy a whole conversation" });
      }
      // OpenCode 1 puts a fork in the server's folder unless it's told otherwise.
      const folder = v2 ? "" : text(rec(await request(path))["directory"]);
      return { before, folder };
    });
    const body = before === undefined ? {} : v2 ? { before } : { messageID: before };
    const forked = await request(`${path}/fork${folder ? `?directory=${encodeURIComponent(folder)}` : ""}`, { method: "POST", body: JSON.stringify(body) });
    return text(v2DataRecord(forked)["id"]);
  }),
};
