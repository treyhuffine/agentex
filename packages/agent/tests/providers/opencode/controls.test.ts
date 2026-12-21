import { describe, expect, it, vi } from "vitest";
import { OpenCodeSession } from "../../../src/providers/opencode/http-session.js";
import { supportsOpenCodeStructuredOutput } from "../../../src/providers/opencode/controls.js";
import type { ControlCapabilities } from "../../../src/control-plane.js";

function fixture(v2 = true) {
  const calls: Array<{ path: string; init?: RequestInit }> = [];
  const replies: Response[] = [];
  const session = new OpenCodeSession({ config: { model: "provider/model" } });
  const internal = session as unknown as {
    _sessionId: string;
    server: unknown;
    client: unknown;
    controlCapabilities: ControlCapabilities;
    connect(): Promise<void>;
    runV2Turn: unknown;
  };
  internal._sessionId = "source";
  internal.server = { apiVersion: v2 ? 2 : 1, serverVersion: "2.4.1", isCurrent: () => true, release: () => undefined };
  internal.client = { request: async (path: string, init?: RequestInit) => {
    calls.push({ path, init });
    const response = replies.shift();
    if (!response) throw new Error(`Missing response for ${path}`);
    return response;
  } };
  internal.controlCapabilities.stopTask = v2;
  internal.controlCapabilities.structuredOutput = !v2;
  internal.controlCapabilities.revert = v2 ? ["before_message"] : [];
  internal.controlCapabilities.imageSources = v2 ? ["url", "base64", "file"] : ["base64"];
  return { session, calls, replies, internal };
}

describe("OpenCode native control plane", () => {
  it("forks before a native message without replacing the original session", async () => {
    const { session, calls, replies } = fixture();
    replies.push(Response.json({ data: { id: "forked" } }));
    expect(await session.controls.fork({ kind: "before_message", id: "boundary" })).toEqual({ status: "ok", value: { sessionId: "forked" } });
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ before: "boundary" });
    expect(session.sessionId).toBe("source");
    expect((await session.controls.fork({ kind: "message", id: "boundary" })).status).toBe("unsupported");
    await session.close();
  });

  it("reads every native history page and retains structured content", async () => {
    const { session, calls, replies } = fixture();
    const image = { id: "message-1", type: "user", content: [{ type: "image", data: "image-data" }] };
    replies.push(Response.json({ data: [image], cursor: { next: "opaque" } }), Response.json({ data: [{ id: "message-2", type: "assistant" }], cursor: { next: null } }));
    const result = await session.controls.snapshot();
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.value.complete).toBe(true);
      expect(result.value.entries.map(entry => entry.id)).toEqual(["message-1", "message-2"]);
      expect(result.value.entries[0]?.native).toEqual(image);
    }
    expect(calls[1]?.path).toContain("cursor=opaque");
    expect(calls[1]?.path).not.toContain("order=");
    await session.close();
  });

  it("keeps a full v1 page without a continuation header explicitly incomplete", async () => {
    const { session, replies } = fixture(false);
    replies.push(Response.json(Array.from({ length: 100 }, (_, i) => ({ info: { id: `message-${i}` }, parts: [] }))));
    expect(await session.controls.snapshot()).toMatchObject({ status: "ok", value: { complete: false } });
    await session.close();
  });

  it("fences history controls from sends and aborts a pending read on close", async () => {
    const { session, internal } = fixture();
    let signal: AbortSignal | undefined;
    internal.client = { request: (_path: string, init: RequestInit) => new Promise((_resolve, reject) => {
      signal = init.signal as AbortSignal;
      signal.addEventListener("abort", () => reject(new DOMException("closed", "AbortError")), { once: true });
    }) };
    const snapshot = session.controls.snapshot();
    await expect(session.send("race")).rejects.toThrow(/native control/);
    expect(await session.controls.fork({ kind: "latest" })).toMatchObject({ status: "rejected", code: "busy" });
    await session.close();
    expect(signal?.aborted).toBe(true);
    expect((await snapshot).status).toBe("failed");
  });

  it("reverts conversation only and requires authoritative native readback", async () => {
    const { session, calls, replies } = fixture();
    replies.push(Response.json({ data: { id: "source" } }), Response.json({ data: {} }), new Response(null, { status: 204 }), Response.json({ data: [{ id: "kept" }], cursor: {} }));
    const result = await session.controls.revert({ kind: "before_message", id: "remove" });
    expect(result).toMatchObject({ status: "ok", value: { filesRestored: false, snapshot: { complete: true, entries: [{ id: "kept" }] } } });
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ messageID: "remove", files: false });
    expect(calls[2]?.path).toMatch(/\/revert\/commit$/);
    await session.close();
  });

  it("does not claim revert success after a malformed snapshot or unsupported endpoint", async () => {
    const { session, replies } = fixture();
    replies.push(Response.json({ data: { id: "source" } }), Response.json({ data: {} }), new Response(null, { status: 204 }), Response.json({ wrong: [] }));
    expect(await session.controls.revert({ kind: "before_message", id: "remove" })).toMatchObject({ status: "failed", mayHaveApplied: true });
    replies.push(new Response(null, { status: 404 }));
    expect((await session.controls.fork({ kind: "latest" })).status).toBe("unsupported");
    await session.close();
  });

  it("refuses a preexisting native staged revert because it can restore files", async () => {
    const { session, calls, replies } = fixture();
    replies.push(Response.json({ data: { id: "source", revert: { messageID: "old", files: [{ file: "important.txt" }] } } }));
    expect((await session.controls.revert({ kind: "before_message", id: "remove" })).status).toBe("unsupported");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init?.method).toBeUndefined();
    await session.close();
  });

  it("applies model/effort/agent selection through native next-turn controls", async () => {
    const { session, calls, replies } = fixture();
    replies.push(new Response(null, { status: 204 }), new Response(null, { status: 204 }));
    expect(await session.controls.reconfigure({ model: "other/new", effort: "high", modeId: "plan" })).toMatchObject({ status: "ok", value: { mode: "next_turn" } });
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ model: { providerID: "other", id: "new", variant: "high" } });
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ agent: "plan" });
    await session.close();
  });

  it("gates V1 schema support on the native prompt format schema, including refs", () => {
    const document = { paths: { "/session/{sessionID}/message": { post: { requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Prompt" } } } } } } }, components: { schemas: {
      Prompt: { properties: { format: { anyOf: [{ properties: { type: { const: "text" } } }, { $ref: "#/components/schemas/JsonFormat" }] } } },
      JsonFormat: { properties: { type: { type: "string", enum: ["json_schema"] }, schema: { type: "object" } } },
    } } };
    expect(supportsOpenCodeStructuredOutput(document)).toBe(true);
    expect(supportsOpenCodeStructuredOutput({ ...document, paths: {} })).toBe(false);
    expect(supportsOpenCodeStructuredOutput({ paths: { "/session/{sessionID}/message": { post: { description: "json_schema format" } } } })).toBe(false);
  });

  it("passes V1 output schemas and preserves native structured output", async () => {
    const { session, calls, replies } = fixture(false);
    replies.push(Response.json({ info: { id: "result", role: "assistant", finish: "stop", structured: { answer: "native" } }, parts: [{ type: "text", text: "done" }] }));
    const schema = { type: "object", properties: { answer: { type: "string" } } };
    const sent = await session.controls.sendMessage({ content: [{ type: "text", text: "answer" }], outputSchema: schema });
    expect(sent.status).toBe("ok");
    if (sent.status === "ok") expect((await sent.value.result).structuredOutput).toEqual({ answer: "native" });
    expect(JSON.parse(String(calls[0]?.init?.body)).format).toEqual({ type: "json_schema", schema });
    await session.close();
  });

  it("refuses V2 output schemas before sending native input", async () => {
    const { session, calls } = fixture();
    expect((await session.controls.sendMessage({ content: [{ type: "text", text: "answer" }], outputSchema: { type: "object" } })).status).toBe("unsupported");
    expect(calls).toEqual([]);
    await session.close();
  });

  it("cancels only an owned running native job and treats acknowledgement separately", async () => {
    const { session, calls, replies } = fixture();
    replies.push(Response.json({ data: [{ id: "job-1", childSessionID: "child-session", sessionID: "source", status: "running" }] }), new Response(null, { status: 204 }));
    expect(await session.controls.stopTask("child-session")).toEqual({ status: "ok", value: { accepted: true } });
    expect(calls[0]?.path).toContain("sessionID=source&status=running&descendants=false");
    expect(calls[1]?.path).toBe("/api/experimental/job/job-1/cancel");
    replies.push(Response.json({ data: [{ id: "foreign", sessionID: "another", status: "running" }] }));
    expect(await session.controls.stopTask("foreign")).toEqual({ status: "ok", value: { accepted: false } });
    expect(calls).toHaveLength(3);
    await session.close();
  });

  it("keeps v1 conversation revert unsupported and sends native content parts", async () => {
    const { session, calls, replies } = fixture(false);
    expect((await session.controls.revert({ kind: "before_message", id: "remove" })).status).toBe("unsupported");
    replies.push(Response.json({ info: { id: "result", role: "assistant", finish: "stop" }, parts: [{ type: "text", text: "done" }] }));
    // Input reconciliation uses client.json in the normal transport; the test targets the prompt request itself.
    const internal = session as unknown as { reconcilePendingInput(): Promise<void> };
    vi.spyOn(internal, "reconcilePendingInput").mockResolvedValue();
    const sent = await session.controls.sendMessage({ content: [{ type: "text", text: "look" }, { type: "image", source: { type: "base64", mediaType: "image/png", data: "AAAA" } }] });
    expect(sent.status).toBe("ok");
    if (sent.status === "ok") await sent.value.result;
    expect(JSON.parse(String(calls[0]?.init?.body)).parts).toEqual([{ type: "text", text: "look" }, { type: "file", mime: "image/png", url: "data:image/png;base64,AAAA" }]);
    await session.close();
  });
});
