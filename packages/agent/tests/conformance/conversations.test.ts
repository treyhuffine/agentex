import { describe, expect, it, vi } from "vitest";
import { nativeRefusal } from "../../src/control-plane.js";
import { createConversations, findTurn, providerConversations, type Conversation, type ConversationAdapter } from "../../src/conversations.js";
import { defineDerivedProvider } from "../../src/derived.js";
import { getProvider } from "../../src/index.js";
import type { ProviderModule } from "../../src/types.js";

const conversation: Conversation = { sessionId: "one", turns: [{ id: "t1", prompt: "hi", messageIds: ["t1", "m2"] }], complete: true, native: [] };
const everything = { read: true, fork: ["latest", "before_turn", "after_turn"] as const };
function adapter(extra: Partial<ConversationAdapter> = {}) {
  const ops: ConversationAdapter = { read: vi.fn(async () => conversation), fork: vi.fn(async () => "two"), ...extra };
  const load = vi.fn(async () => ops);
  return { ops, load };
}

describe("conversation operations", () => {
  it("loads the provider's code only when it's used", async () => {
    const { ops, load } = adapter();
    const conversations = createConversations(everything, load);
    expect(load).not.toHaveBeenCalled();
    expect(await conversations.read("one", { cwd: "/here" })).toEqual({ status: "ok", value: conversation });
    expect(ops.read).toHaveBeenCalledWith("one", { cwd: "/here" });
    expect(await conversations.fork("one", { kind: "after_turn", turnId: "t1" })).toEqual({ status: "ok", value: { sessionId: "two" } });
  });

  it("refuses what it can without asking the provider", async () => {
    const { load } = adapter();
    const latestOnly = createConversations({ read: false, fork: ["latest"] }, load);
    expect(await latestOnly.read("one")).toMatchObject({ status: "unsupported" });
    expect(await latestOnly.fork("one", { kind: "before_turn", turnId: "t1" })).toMatchObject({ status: "unsupported" });
    const conversations = createConversations(everything, load);
    expect(await conversations.read("")).toMatchObject({ status: "rejected", code: "invalid_input" });
    expect(await conversations.fork("one", { kind: "before_turn", turnId: "" })).toMatchObject({ status: "rejected", code: "invalid_boundary" });
    expect(await conversations.fork("one", { kind: "latest" }, { signal: AbortSignal.abort() })).toMatchObject({ status: "failed" });
    expect(await providerConversations({} as ProviderModule).read("one")).toMatchObject({ status: "unsupported" });
    expect(load).not.toHaveBeenCalled();
  });

  it("never reports a fork that didn't make a new conversation", async () => {
    for (const forked of ["", "one"]) {
      expect(await createConversations(everything, adapter({ fork: async () => forked }).load).fork("one", { kind: "latest" })).toMatchObject({ status: "failed", mayHaveApplied: true });
    }
    const refusing = createConversations(everything, adapter({ fork: async () => { throw nativeRefusal("no"); } }).load);
    expect(await refusing.fork("one", { kind: "latest" })).toMatchObject({ status: "failed", mayHaveApplied: false });
    const unreadable = createConversations(everything, adapter({ read: async () => { throw new Error("bad file"); } }).load);
    expect(await unreadable.read("one")).toMatchObject({ status: "failed", reason: "bad file", mayHaveApplied: false });
  });

  it("finds a turn by id, and says when earlier turns aren't listed", () => {
    expect(findTurn(conversation, "t1")).toBe(0);
    expect(() => findTurn(conversation, "m2")).toThrow("Turn m2 is not in this conversation");
    expect(() => findTurn({ ...conversation, complete: false }, "t0")).toThrow("only lists its later turns");
  });

  it("gives a derived provider its base's operations with its own settings", async () => {
    const base = getProvider("claude");
    const read = vi.spyOn(base.conversations!, "read").mockResolvedValue({ status: "ok", value: conversation });
    const fork = vi.spyOn(base.conversations!, "fork").mockResolvedValue({ status: "ok", value: { sessionId: "two" } });
    const derived = defineDerivedProvider({ id: "work-claude", extends: "claude", label: "Work", env: { CLAUDE_CONFIG_DIR: "/work" }, command: "work-claude" });
    try {
      expect(derived.capabilities.conversations).toEqual(base.capabilities.conversations);
      await derived.conversations!.read("one", { cwd: "/here", env: { MINE: "1" } });
      await derived.conversations!.fork("one", { kind: "latest" });
      expect(read.mock.calls[0]![1]).toMatchObject({ cwd: "/here", env: { CLAUDE_CONFIG_DIR: "/work", MINE: "1" }, config: { command: "work-claude" } });
      expect(fork.mock.calls[0]![2]).toMatchObject({ env: { CLAUDE_CONFIG_DIR: "/work" }, config: { command: "work-claude" } });
    } finally { read.mockRestore(); fork.mockRestore(); }
  });
});
