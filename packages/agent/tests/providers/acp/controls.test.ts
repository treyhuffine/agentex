import { describe, expect, it, vi } from "vitest";
import path from "node:path";
import { acpProvider } from "../../../src/providers/acp/index.js";
const MOCK = path.resolve(import.meta.dirname, "../../fixtures/mock-acp-agent.mjs");
const provider = acpProvider({ id: "control-acp", command: [process.execPath, MOCK] });

describe("ACP negotiated native controls", () => {
  it("treats absent image/config capabilities as unsupported", async () => {
    const session = await provider.createSession!({});
    try {
      expect(session.controls!.capabilities.imageSources).toEqual([]);
      expect(session.controls!.capabilities.liveConfiguration).toEqual(["modeId"]);
      expect((await session.controls!.sendMessage({ content: [{ type: "image", source: { type: "base64", mediaType: "image/png", data: "AAAA" } }] })).status).toBe("unsupported");
      expect((await session.controls!.reconfigure({ model: "model-b" })).status).toBe("unsupported");
      expect(await session.controls!.reconfigure({ modeId: "plan" })).toMatchObject({ status: "ok", value: { mode: "live" } });
      expect((await (await session.send("hello")).result).summary).toContain("mode=plan");
    } finally { await session.close(); }
  });

  it("preserves advertised image content and applies native config option ids", async () => {
    const session = await provider.createSession!({ env: { MOCK_ACP_CONTROLS: "1" } });
    try {
      expect(session.controls!.capabilities.imageSources).toEqual(["base64"]);
      expect(session.controls!.capabilities.liveConfiguration).toEqual(["modeId", "model", "thinking"]);
      expect(await session.controls!.reconfigure({ model: "model-b", thinking: "high" })).toEqual({ status: "ok", value: { mode: "live", applied: { model: "model-b", thinking: "high" } } });
      expect((await session.controls!.reconfigure({ model: "bad" })).status).toBe("rejected");
      const sent = await session.controls!.sendMessage({ content: [{ type: "text", text: "look" }, { type: "image", source: { type: "base64", mediaType: "image/png", data: "AAAA" } }] });
      expect(sent.status).toBe("ok");
      if (sent.status === "ok") expect((await sent.value.result).summary).toContain("images=1");
      expect((await session.controls!.steer({ content: [{ type: "text", text: "change" }] }, "native-turn")).status).toBe("unsupported");
    } finally { await session.close(); }
  });

  it("aborts a hung startup and settles a crashed native prompt", async () => {
    const abort = new AbortController();
    const startup = provider.createSession!({ env: { MOCK_ACP_HANG_INITIALIZE: "1" }, signal: abort.signal });
    setTimeout(() => abort.abort(), 100);
    await expect(startup).rejects.toThrow(/closed/i);
    const session = await provider.createSession!({ env: { MOCK_ACP_CRASH_PROMPT: "1" } });
    try {
      const turn = await (await session.send("hello")).result;
      expect(turn.status).toBe("failed");
      await vi.waitFor(() => expect(session.state).toBe("closed"));
    } finally { await session.close(); }
  });
});
