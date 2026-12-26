import type { ProviderModule, ProviderRuntimeContext } from "./types.js";
import { ControlFailure, controlFailureResult, unsupportedControl, type ControlResult } from "./control-plane.js";

/** One exchange: something the person sent, and everything until they sent something else. */
export interface ConversationTurn {
  /** What fork() and controls.revert() take. The provider's own id. */
  id: string;
  /** The text the person sent. Null when there is none, as for a turn the agent started itself. */
  prompt: string | null;
  /** The provider's ids for the messages in this turn, in order. */
  messageIds: readonly string[];
}

export interface Conversation {
  sessionId: string;
  turns: readonly ConversationTurn[];
  /** False when earlier or later turns exist that aren't listed, such as after Claude compacts. */
  complete: boolean;
  /** The provider's own records, in order and unchanged. */
  native: readonly unknown[];
}

/** Where a fork ends. `after_turn` keeps the turn, `before_turn` doesn't. */
export type ForkPoint = { kind: "latest" } | { kind: "before_turn" | "after_turn"; turnId: string };

export interface ConversationCapabilities {
  read: boolean;
  fork: readonly ForkPoint["kind"][];
}

export interface ConversationContext extends ProviderRuntimeContext {
  signal?: AbortSignal;
}

/**
 * Work on a saved conversation by its session id. Neither operation needs a live
 * session, disturbs one that is open, or runs the model.
 *
 * Both see what the provider has saved. During a turn that includes the part of
 * it written so far, so wait for the turn to finish when you want all of it.
 */
export interface ConversationOps {
  read(sessionId: string, ctx?: ConversationContext): Promise<ControlResult<Conversation>>;
  /** Copy the conversation up to a point into a new one, and return its id. The original stays as it is. */
  fork(sessionId: string, point: ForkPoint, ctx?: ConversationContext): Promise<ControlResult<{ sessionId: string }>>;
}

/** What a provider supplies: only the native work. Throw ControlFailure for a specific outcome. */
export interface ConversationAdapter {
  read(sessionId: string, ctx: ConversationContext): Promise<Conversation>;
  fork(sessionId: string, point: ForkPoint, ctx: ConversationContext): Promise<string>;
}

/** Add the shared checks around a provider's native work, loaded on first use. */
export function createConversations(capabilities: ConversationCapabilities, load: () => Promise<ConversationAdapter>): ConversationOps {
  const run = async <T>(changes: boolean, sessionId: string, ctx: ConversationContext, operation: (adapter: ConversationAdapter) => Promise<T>): Promise<ControlResult<T>> => {
    if (!sessionId) return { status: "rejected", code: "invalid_input", reason: "Session id must not be empty" };
    try {
      ctx.signal?.throwIfAborted();
      return { status: "ok", value: await operation(await load()) };
    } catch (error) { return controlFailureResult(error, changes); }
  };
  return {
    read: async (sessionId, ctx = {}) => capabilities.read
      ? run(false, sessionId, ctx, (adapter) => adapter.read(sessionId, ctx))
      : unsupportedControl("This provider can't read a saved conversation"),
    fork: async (sessionId, point, ctx = {}) => {
      if (!capabilities.fork.includes(point.kind)) return unsupportedControl(`This provider can't fork at ${point.kind}`);
      if (point.kind !== "latest" && !point.turnId) return { status: "rejected", code: "invalid_boundary", reason: "Turn id must not be empty" };
      return run(true, sessionId, ctx, async (adapter) => {
        const forked = await adapter.fork(sessionId, point, ctx);
        if (!forked || forked === sessionId) throw new Error("The provider did not return a new conversation");
        return { sessionId: forked };
      });
    },
  };
}

/** Find a turn, or answer `invalid_boundary` before anything changes. */
export function findTurn(conversation: Pick<Conversation, "turns" | "complete">, turnId: string): number {
  const index = conversation.turns.findIndex((turn) => turn.id === turnId);
  if (index >= 0) return index;
  throw new ControlFailure({ status: "rejected", code: "invalid_boundary", reason: `Turn ${turnId} is not in this conversation${conversation.complete ? "" : ", which only lists its later turns"}` });
}

/** Forking before the first turn would keep nothing. */
export function nothingBefore(): ControlFailure {
  return new ControlFailure({ status: "rejected", code: "invalid_boundary", reason: "Nothing comes before the first turn. Start a new session instead" });
}

const UNSUPPORTED = createConversations({ read: false, fork: [] }, () => Promise.reject(new Error("unreachable")));

/** A provider's conversation operations. Providers without them answer `unsupported`. */
export function providerConversations(provider: ProviderModule): ConversationOps {
  return provider.conversations ?? UNSUPPORTED;
}
