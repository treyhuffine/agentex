#!/usr/bin/env node
// A deterministic mock ACP *agent* (the agent side of the Agent Client
// Protocol), built on the real @agentclientprotocol/sdk AgentSideConnection so
// agentex's ACP client can be tested end-to-end without a real coding agent.
//
// Prompt-text triggers:
//   "ask-permission" → emits a permission request before finishing
//   "refuse"         → returns stopReason "refusal"
//   (otherwise)      → returns stopReason "end_turn"
import * as acp from "@agentclientprotocol/sdk";
import { Readable, Writable } from "node:stream";

class MockAgent {
  constructor(connection) {
    this.connection = connection;
    this.pending = new Map();
    this.lastModeId = null;
    this.configOptions = [
      { id: "native-model", name: "Model", category: "model", type: "select", currentValue: "model-a", options: [{ value: "model-a", name: "A" }, { value: "model-b", name: "B" }] },
      { id: "native-thinking", name: "Thinking", category: "thought_level", type: "select", currentValue: "low", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
    ];
  }

  async initialize() {
    if (process.env.MOCK_ACP_HANG_INITIALIZE) await new Promise(() => {});
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: { loadSession: true, ...(process.env.MOCK_ACP_CONTROLS ? { promptCapabilities: { image: true } } : {}) },
    };
  }

  async loadSession(params) {
    // Resume an existing session id — the client keeps using params.sessionId.
    this.loadedSessionId = params.sessionId;
    return {};
  }

  async newSession() {
    const sessionId = "sess-" + Math.random().toString(16).slice(2, 10);
    if (process.env.MOCK_ACP_CONTEXT) {
      setTimeout(() => this.connection.sessionUpdate({ sessionId, update: {
        sessionUpdate: "usage_update", used: 12, size: 100, cost: { amount: 3, currency: "USD" },
      } }), 30);
    }
    return {
      sessionId,
      ...(process.env.MOCK_ACP_CONTROLS ? { configOptions: this.configOptions } : {}),
      modes: {
        currentModeId: "default",
        availableModes: [
          { id: "default", name: "Default", description: "Normal mode" },
          { id: "plan", name: "Plan", description: "Read-only planning" },
        ],
      },
    };
  }

  async authenticate() {
    return {};
  }

  async setSessionMode(params) {
    this.lastModeId = params.modeId;
    return {};
  }

  async setSessionConfigOption(params) {
    const option = this.configOptions.find(option => option.id === params.configId);
    if (process.env.MOCK_ACP_REFUSE === params.configId) throw new acp.RequestError(-32000, "Not on this plan");
    if (!option || !option.options.some(item => item.value === params.value)) throw new Error("Invalid native config value");
    // An agent can settle on something close to what was asked.
    option.currentValue = process.env.MOCK_ACP_SETTLE === params.configId ? option.options[0].value : params.value;
    // Each model can have its own thinking levels, and picking one starts over at its default.
    if (process.env.MOCK_ACP_MODEL_LEVELS && params.configId === "native-model") {
      const levels = params.value === "model-b" ? ["low", "max"] : ["low", "high"];
      Object.assign(this.configOptions.find(item => item.id === "native-thinking"), { currentValue: "low", options: levels.map(value => ({ value, name: value })) });
    }
    return { configOptions: this.configOptions };
  }

  async cancel(params) {
    this.pending.get(params.sessionId)?.abort();
  }

  async prompt(params) {
    if (process.env.MOCK_ACP_CRASH_PROMPT) process.exit(2);
    const sessionId = params.sessionId;
    const text = (params.prompt ?? []).map((p) => (p && p.type === "text" ? p.text : "")).join(" ");
    if (process.env.MOCK_ACP_CONTEXT) await this.connection.sessionUpdate({ sessionId, update: {
      sessionUpdate: "usage_update", used: text === "compact" ? 3 : 70, size: text === "compact" ? 200 : 100,
    } });
    const ac = new AbortController();
    this.pending.set(sessionId, ac);

    // "slow-leak": emit an early chunk, stall long enough for the client to time
    // out and cancel, then flush a LATE straggler before resolving cancelled —
    // exercises the client's turn-isolation (the late chunk must not bleed into
    // the next turn).
    if (text.includes("slow-leak")) {
      await this.connection.sessionUpdate({
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "EARLY1 " } },
      });
      await new Promise((r) => setTimeout(r, 300));
      await this.connection.sessionUpdate({
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "LATE1" } },
      });
      this.pending.delete(sessionId);
      return { stopReason: ac.signal.aborted ? "cancelled" : "end_turn" };
    }

    await this.connection.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `[mode=${this.lastModeId ?? "none"}] Hello from mock. ${process.env.MOCK_ACP_CONTROLS ? `[images=${params.prompt.filter(part => part.type === "image").length}]` : ""}` },
      },
    });
    await this.connection.sessionUpdate({
      sessionId,
      update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking..." } },
    });
    await this.connection.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc1",
        title: "read file",
        kind: "read",
        status: "pending",
        rawInput: { path: "/x" },
      },
    });
    await this.connection.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc1",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "file contents" } }],
        rawOutput: { content: "file contents" },
      },
    });

    if (text.includes("ask-permission")) {
      const resp = await this.connection.requestPermission({
        sessionId,
        toolCall: {
          toolCallId: "tc2",
          title: "edit config",
          kind: "edit",
          status: "pending",
          rawInput: { path: "/cfg", content: "x" },
        },
        options: [
          { kind: "allow_once", name: "Allow", optionId: "allow" },
          { kind: "reject_once", name: "Reject", optionId: "reject" },
        ],
      });
      if (resp.outcome.outcome === "cancelled") {
        this.pending.delete(sessionId);
        return { stopReason: "cancelled" };
      }
      await this.connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: resp.outcome.optionId === "allow" ? "applied" : "skipped" },
        },
      });
    }

    this.pending.delete(sessionId);
    if (text.includes("refuse")) return { stopReason: "refusal" };
    return { stopReason: "end_turn" };
  }
}

const input = Writable.toWeb(process.stdout);
const output = Readable.toWeb(process.stdin);
const stream = acp.ndJsonStream(input, output);
new acp.AgentSideConnection((conn) => new MockAgent(conn), stream);
