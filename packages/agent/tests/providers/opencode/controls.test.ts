import { afterEach, describe, expect, it, vi } from "vitest";
import type { ControlCapabilities } from "../../../src/control-plane.js";
import { createConversations, type ForkPoint } from "../../../src/conversations.js";
import { openCodeConversationCapabilities, openCodeControlCapabilities } from "../../../src/providers/opencode/capabilities.js";
import type { OpenCodeClient } from "../../../src/providers/opencode/client.js";
import { openCodeFeatures, readOpenCodeFeatures } from "../../../src/providers/opencode/controls.js";
import { openCodeConversations } from "../../../src/providers/opencode/conversations.js";
import { OpenCodeSession } from "../../../src/providers/opencode/http-session.js";
import { defaultV2Agent } from "../../../src/providers/opencode/v2.js";

const { acquire } = vi.hoisted(() => ({ acquire: vi.fn() }));
vi.mock("../../../src/providers/opencode/runtime.js", async (original) => ({ ...(await original<object>()), acquireOpenCodeRuntime: acquire }));
afterEach(() => { acquire.mockReset(); });

type Reply = unknown | Response | ((body: Record<string, unknown>) => unknown);
interface Call { method: string; path: string; body: Record<string, unknown> }

/** A server that answers `"METHOD /path"`, without the query. Anything else is a 404. */
function server(routes: Record<string, Reply>) {
  const calls: Call[] = [];
  const request = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const call = { method: init.method ?? "GET", path, body: init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {} };
    calls.push(call);
    const reply = routes[`${call.method} ${path.split("?")[0]}`];
    const value = typeof reply === "function" ? (reply as (body: Record<string, unknown>) => unknown)(call.body) : reply;
    if (value === undefined) return new Response(null, { status: 404 });
    return value instanceof Response ? value.clone() : Response.json(value);
  };
  const client = { request, json: async (path: string) => (await request(path)).json(), ok: async (path: string, init?: RequestInit) => { await request(path, init); } } as unknown as OpenCodeClient;
  const changes = () => calls.filter((call) => call.method !== "GET").map(({ method, path, body }) => [`${method} ${path}`, body]);
  return { calls, client, changes };
}

function openSession(routes: Record<string, Reply>, v2 = true) {
  const peer = server(routes);
  const session = new OpenCodeSession({ config: { model: "provider/model", planMode: true } });
  const internal = session as unknown as { _sessionId: string; server: unknown; client: unknown; controlCapabilities: ControlCapabilities; reconcilePendingInput(): Promise<void> };
  Object.assign(internal, { _sessionId: "source", client: peer.client, server: { apiVersion: v2 ? 2 : 1, serverVersion: "2.4.1", isCurrent: () => true, release: () => undefined } });
  Object.assign(internal.controlCapabilities, openCodeControlCapabilities, v2 ? { structuredOutput: false } : { revert: false, stopTask: false, imageSources: ["base64"] });
  vi.spyOn(internal, "reconcilePendingInput").mockResolvedValue();
  return { session, ...peer };
}

const message = (id: string, type = "user", text = id) => ({ id, type, ...(type === "user" ? { text } : {}) });
const refusal = (status: number, _tag: string, reason = _tag) => Response.json({ _tag, message: reason }, { status });

describe("OpenCode live controls", () => {
  const reverting = (after: object[], extra: Record<string, Reply> = {}) => {
    let committed = false;
    return openSession({
      "GET /api/session/source/message": () => ({ data: committed ? after : [message("m1"), message("a1", "assistant"), message("m2")], cursor: {} }),
      "GET /api/session/source": { data: { id: "source" } },
      "POST /api/session/source/revert/stage": { data: {} },
      "POST /api/session/source/revert/commit": () => { committed = true; return new Response(null, { status: 204 }); },
      "DELETE /api/session/source/revert": new Response(null, { status: 204 }),
      ...extra,
    });
  };

  it("reverts the conversation alone, then reads it back", async () => {
    const { session, changes } = reverting([message("m1"), message("a1", "assistant")]);
    expect(await session.controls.revert("m2")).toMatchObject({ status: "ok", value: { filesRestored: false, conversation: { sessionId: "source", complete: true, turns: [{ id: "m1", prompt: "m1", messageIds: ["m1", "a1"] }] } } });
    expect(changes()).toEqual([
      ["POST /api/session/source/revert/stage", { messageID: "m2", files: false }],
      ["POST /api/session/source/revert/commit", {}],
    ]);
    await session.close();
  });

  it("changes nothing for a turn it can't find, or a revert someone else started", async () => {
    const unknown = reverting([]);
    expect(await unknown.session.controls.revert("a1")).toMatchObject({ status: "rejected", code: "invalid_boundary" });
    const staged = reverting([], { "GET /api/session/source": { data: { id: "source", revert: { messageID: "m1", files: [{ file: "important.txt" }] } } } });
    expect(await staged.session.controls.revert("m2")).toMatchObject({ status: "rejected", code: "busy" });
    expect([...unknown.changes(), ...staged.changes()]).toEqual([]);
    await Promise.all([unknown.session.close(), staged.session.close()]);
  });

  it("takes back a revert that couldn't be finished", async () => {
    const { session, changes } = reverting([], { "POST /api/session/source/revert/commit": refusal(500, "ServerError", "disk is full") });
    expect(await session.controls.revert("m2")).toMatchObject({ status: "failed", reason: "disk is full", mayHaveApplied: true });
    expect(changes().at(-1)).toEqual(["DELETE /api/session/source/revert", {}]);
    await session.close();
  });

  it("doesn't claim a revert it can't see", async () => {
    const still = reverting([message("m1"), message("m2")]);
    expect(await still.session.controls.revert("m2")).toMatchObject({ status: "failed", mayHaveApplied: true });
    const refused = reverting([], { "POST /api/session/source/revert/stage": refusal(409, "SessionBusyError") });
    expect(await refused.session.controls.revert("m2")).toMatchObject({ status: "rejected", code: "busy" });
    await Promise.all([still.session.close(), refused.session.close()]);
  });

  it("changes model, effort and mode on the session, and says plan mode is off", async () => {
    const { session, changes } = openSession({ "POST /api/session/source/model": new Response(null, { status: 204 }), "POST /api/session/source/agent": new Response(null, { status: 204 }) });
    expect(await session.controls.reconfigure({ model: "other/new", effort: "high", modeId: "build" })).toEqual({ status: "ok", value: { applied: { model: "other/new", effort: "high", modeId: "build", planMode: false }, mode: "next_turn" } });
    expect(changes()).toEqual([
      ["POST /api/session/source/model", { model: { providerID: "other", id: "new", variant: "high" } }],
      ["POST /api/session/source/agent", { agent: "build" }],
    ]);
    expect(await session.controls.reconfigure({ model: "no-provider" })).toMatchObject({ status: "rejected", code: "invalid_input" });
    await session.close();
  });

  it("says when only some of a change went in", async () => {
    const { session } = openSession({ "POST /api/session/source/model": new Response(null, { status: 204 }), "POST /api/session/source/agent": refusal(400, "InvalidRequest", "no such agent") });
    expect(await session.controls.reconfigure({ effort: "low", modeId: "nope" })).toMatchObject({ status: "failed", reason: "no such agent", mayHaveApplied: true });
    expect(await session.controls.reconfigure({ modeId: "nope" })).toMatchObject({ status: "failed", mayHaveApplied: false });
    expect(session.controls.configuration).toEqual({});
    await session.close();
  });

  it("stops only this conversation's own running work", async () => {
    const jobs = [{ id: "job-1", childSessionID: "child", sessionID: "source", status: "running" }, { id: "foreign", sessionID: "another", status: "running" }];
    const { session, calls, changes } = openSession({ "GET /api/experimental/job": { data: jobs }, "POST /api/experimental/job/job-1/cancel": new Response(null, { status: 204 }) });
    // A subagent's background_task events carry its session id.
    expect(await session.controls.stopTask("child")).toEqual({ status: "ok", value: { accepted: true } });
    expect(await session.controls.stopTask("job-1")).toEqual({ status: "ok", value: { accepted: true } });
    expect(await session.controls.stopTask("foreign")).toEqual({ status: "ok", value: { accepted: false } });
    expect(calls[0]!.path).toContain("sessionID=source&status=running&descendants=false");
    expect(changes()).toHaveLength(2);
    await session.close();
  });

  it("lets go of a request the session closed under", async () => {
    const { session } = openSession({});
    let signal: AbortSignal | undefined;
    Object.assign(session, { client: { request: (_path: string, init: RequestInit) => new Promise((_resolve, reject) => {
      signal = init.signal!;
      signal.addEventListener("abort", () => reject(new DOMException("closed", "AbortError")), { once: true });
    }) } });
    const revert = session.controls.revert("m2");
    await vi.waitFor(() => expect(signal).toBeDefined());
    await session.close();
    expect(await revert).toMatchObject({ status: "failed", mayHaveApplied: false });
  });

  it("sends OpenCode 1 images and a schema with the message", async () => {
    const { session, calls } = openSession({ "POST /session/source/message": { info: { id: "r", parentID: "prompt", role: "assistant", finish: "stop", structured: { answer: "native" } }, parts: [{ type: "text", text: "done" }] } }, false);
    const schema = { type: "object" };
    const { result } = await session.send({ content: [{ type: "text", text: "look" }, { type: "image", source: { type: "base64", mediaType: "image/png", data: "AAAA" } }], outputSchema: schema });
    expect(await result).toMatchObject({ status: "completed", structuredOutput: { answer: "native" }, conversationTurnId: "prompt" });
    expect(calls.find((call) => call.method === "POST")!.body).toMatchObject({
      parts: [{ type: "text", text: "look" }, { type: "file", mime: "image/png", url: "data:image/png;base64,AAAA" }], format: { type: "json_schema", schema },
    });
    await session.close();
  });
});

describe("OpenCode's default mode", () => {
  it("is the first one a person can pick, other than plan", async () => {
    const pick = (...agents: object[]) => defaultV2Agent({ json: async <T>() => ({ data: agents }) as T });
    const plan = { id: "plan", mode: "primary" }, build = { id: "build", mode: "primary" };
    expect(await pick({ id: "title", mode: "primary", hidden: true }, { id: "general", mode: "subagent" }, plan, build)).toBe("build");
    // OpenCode puts the person's own default first.
    expect(await pick({ id: "mine", mode: "all" }, build, plan)).toBe("mine");
    expect(await pick(plan)).toBeUndefined();
  });
});

describe("OpenCode features", () => {
  const post = (schema: object) => ({ post: { requestBody: { content: { "application/json": { schema } } } } });
  const text = { type: "string" };

  it("reads both versions' documents, through references and alternatives", () => {
    expect(openCodeFeatures({
      paths: {
        "/session/{sessionID}/message": post({ $ref: "#/components/schemas/Prompt" }),
        "/session/{sessionID}/fork": post({ properties: { messageID: text } }),
      },
      components: { schemas: {
        Prompt: { properties: { format: { anyOf: [{ properties: { type: { const: "text" } } }, { $ref: "#/components/schemas/Json" }] } } },
        Json: { properties: { type: { enum: ["json_schema"] }, schema: { type: "object" } } },
      } },
    })).toEqual({ forkAtTurn: true, revert: false, stopTask: false, messageSchema: true });
    expect(openCodeFeatures({ paths: {
      "/api/session/{sessionID}/fork": post({ properties: { before: text } }),
      "/api/session/{sessionID}/revert/stage": post({ allOf: [{ properties: { messageID: text } }, { properties: { files: { type: "boolean" } } }] }),
      "/api/session/{sessionID}/revert/commit": { post: {} },
      "/api/experimental/job": { get: {} }, "/api/experimental/job/{id}/cancel": { post: {} },
    } })).toEqual({ forkAtTurn: true, revert: true, stopTask: true, messageSchema: false });
  });

  it("offers nothing it can't see", () => {
    const none = { forkAtTurn: false, revert: false, stopTask: false, messageSchema: false };
    expect(openCodeFeatures(null)).toEqual(none);
    const loop = { $ref: "#/components/schemas/Loop" };
    expect(openCodeFeatures({ paths: {
      "/session/{sessionID}/message": post(loop),
      // Without `files`, a revert would restore them.
      "/api/session/{sessionID}/revert/stage": post({ properties: { messageID: text } }), "/api/session/{sessionID}/revert/commit": { post: {} },
    }, components: { schemas: { Loop: loop } } })).toEqual(none);
  });

  it("reads a server's document once, and again after a failure", async () => {
    const json = vi.fn().mockRejectedValueOnce(new Error("starting")).mockResolvedValue({ paths: {} });
    const client = { json } as unknown as OpenCodeClient;
    await expect(readOpenCodeFeatures(client, true)).rejects.toThrow("starting");
    await Promise.all([readOpenCodeFeatures(client, true), readOpenCodeFeatures(client, true)]);
    expect(json).toHaveBeenCalledTimes(2);
  });
});

describe("OpenCode conversations", () => {
  const conversations = createConversations(openCodeConversationCapabilities, async () => openCodeConversations);
  const release = vi.fn();
  const use = (routes: Record<string, Reply>, v2: boolean) => {
    const peer = server(routes);
    acquire.mockResolvedValue({ server: { client: peer.client, apiVersion: v2 ? 2 : 1, serverVersion: v2 ? "2.4.1" : "1.3.2", isCurrent: () => true, release } });
    return peer;
  };
  const forkDocument = { "GET /openapi.json": { paths: { "/api/session/{sessionID}/fork": { post: { requestBody: { content: { "application/json": { schema: { properties: { before: {} } } } } } } } } },
    "GET /doc": { paths: { "/session/{sessionID}/fork": { post: { requestBody: { content: { "application/json": { schema: { properties: { messageID: {} } } } } } } } } } };

  it("reads OpenCode 2 a page at a time, until a page is empty", async () => {
    const pages = [[message("m1"), message("a1", "assistant")], [message("s1", "synthetic"), message("m2")], []];
    let page = 0;
    const { calls } = use({ "GET /api/session/source/message": () => ({ data: pages[page++], cursor: { next: `page-${page}` } }) }, true);
    expect(await conversations.read("source")).toMatchObject({ status: "ok", value: { complete: true, turns: [{ id: "m1", messageIds: ["m1", "a1", "s1"] }, { id: "m2", messageIds: ["m2"] }] } });
    expect(calls.map((call) => call.path.split("?")[1])).toEqual(["limit=100&order=asc", "limit=100&cursor=page-1", "limit=100&cursor=page-2"]);
    expect(release).toHaveBeenCalled();
    use({ "GET /api/session/source/message": { data: [message("m1")], cursor: { next: "same" } } }, true);
    expect(await conversations.read("source")).toMatchObject({ status: "failed", reason: expect.stringContaining("repeated a page") });
  });

  it("reads OpenCode 1 whole, and skips messages it wrote itself", async () => {
    const v1 = (id: string, role: string, ...parts: object[]) => ({ info: { id, role }, parts });
    use({ "GET /session/source/message": [
      v1("m1", "user", { type: "text", text: "first" }), v1("a1", "assistant", { type: "text", text: "hi" }),
      v1("c1", "user", { type: "compaction" }), v1("s1", "user", { type: "text", text: "Continue", synthetic: true }),
      v1("m2", "user", { type: "file", url: "data:" }),
    ] }, false);
    expect(await conversations.read("source")).toMatchObject({ status: "ok", value: { complete: true, turns: [{ id: "m1", prompt: "first", messageIds: ["m1", "a1", "c1", "s1"] }, { id: "m2", prompt: null }] } });
  });

  it.each<[ForkPoint, string | undefined]>([
    [{ kind: "latest" }, undefined], [{ kind: "before_turn", turnId: "m2" }, "m2"], [{ kind: "after_turn", turnId: "m1" }, "m2"], [{ kind: "after_turn", turnId: "m2" }, undefined],
  ])("forks at %j on both versions, in the conversation's folder", async (point, before) => {
    const v2 = use({ ...forkDocument, "GET /api/session/source/message": { data: [message("m1"), message("m2")], cursor: {} }, "POST /api/session/source/fork": { data: { id: "forked" } } }, true);
    expect(await conversations.fork("source", point)).toEqual({ status: "ok", value: { sessionId: "forked" } });
    expect(v2.changes()).toEqual([["POST /api/session/source/fork", before ? { before } : {}]]);
    const v1 = use({ ...forkDocument, "GET /session/source": { id: "source", directory: "/a folder" }, "POST /session/source/fork": { id: "forked" },
      "GET /session/source/message": ["m1", "m2"].map((id) => ({ info: { id, role: "user" }, parts: [{ type: "text", text: id }] })) }, false);
    expect(await conversations.fork("source", point)).toEqual({ status: "ok", value: { sessionId: "forked" } });
    expect(v1.changes()).toEqual([["POST /session/source/fork?directory=%2Fa%20folder", before ? { messageID: before } : {}]]);
  });

  it("never asks for a turn that isn't there, since OpenCode 1 would copy everything", async () => {
    const { changes } = use({ ...forkDocument, "GET /session/source": { id: "source" }, "POST /session/source/fork": { id: "forked" }, "GET /session/source/message": [{ info: { id: "m1", role: "user" }, parts: [{ type: "text", text: "x" }] }] }, false);
    expect(await conversations.fork("source", { kind: "after_turn", turnId: "missing" })).toMatchObject({ status: "rejected", code: "invalid_boundary" });
    expect(await conversations.fork("source", { kind: "before_turn", turnId: "m1" })).toMatchObject({ status: "rejected", code: "invalid_boundary" });
    expect(changes()).toEqual([]);
  });

  it("tells apart a missing conversation, an old version and a server that failed", async () => {
    use({ "GET /api/session/source/message": refusal(404, "SessionNotFoundError") }, true);
    expect(await conversations.read("source")).toMatchObject({ status: "rejected", code: "not_found" });
    use({ "GET /session/source": Response.json({ name: "NotFoundError", data: { message: "gone" } }, { status: 404 }) }, false);
    expect(await conversations.fork("source", { kind: "latest" })).toMatchObject({ status: "rejected", code: "not_found", reason: "gone" });
    use({}, true);
    expect(await conversations.fork("source", { kind: "latest" })).toMatchObject({ status: "unsupported" });
    use({ "GET /openapi.json": { paths: {} }, "GET /api/session/source/message": { data: [message("m1"), message("m2")], cursor: {} } }, true);
    expect(await conversations.fork("source", { kind: "after_turn", turnId: "m1" })).toMatchObject({ status: "unsupported" });
    use({ "POST /api/session/source/fork": refusal(503, "ServerError", "restarting") }, true);
    expect(await conversations.fork("source", { kind: "latest" })).toMatchObject({ status: "failed", reason: "restarting", mayHaveApplied: true });
    acquire.mockRejectedValue(new Error("no opencode here"));
    expect(await conversations.fork("source", { kind: "latest" })).toMatchObject({ status: "failed", reason: "no opencode here", mayHaveApplied: false });
  });
});
