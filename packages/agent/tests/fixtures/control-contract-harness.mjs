#!/usr/bin/env node
// Deterministic native protocol peer for the shared adapter contract. No model calls.
import { createInterface } from "node:readline";
import { Readable, Writable } from "node:stream";
const provider = process.env.CONTRACT_PROVIDER;
const scenario = process.env.CONTRACT_SCENARIO ?? "success";
const id = "contract-session";
const write = value => process.stdout.write(JSON.stringify(value) + "\n");
let turn = 0;
let active = null;
let pendingReply = null;
const rpc = (requestId, result) => write({ jsonrpc: "2.0", id: requestId, result });
const note = (method, params) => write({ jsonrpc: "2.0", method, params });
const agyResult = status => ({ event: "result", result: { conversation_id: id, status, response: "contract done", duration_seconds: 0.1, num_turns: turn, usage: { input_tokens: turn, output_tokens: turn, total_tokens: turn * 2, thinking_tokens: 0, cache_read_tokens: 0 } } });
function terminal(interrupted = false) {
  if (!active) return;
  if (provider === "codex") note("turn/completed", { threadId: id, turn: { id: active, status: interrupted ? "interrupted" : "completed" } });
  else if (provider === "claude") write({ type: "result", uuid: `result-${active}`, session_id: id, ...(interrupted
    ? { subtype: "error_during_execution", is_error: true, stop_reason: null, terminal_reason: "aborted_streaming" }
    : { subtype: "success", result: "contract done", is_error: false, stop_reason: "end_turn" }) });
  else if (provider === "pi") write({ type: "agent_end", messages: [] });
  else if (provider === "antigravity") write(agyResult(interrupted ? "INTERRUPTED" : "SUCCESS"));
  active = null;
}
function begin(request) {
  active = `contract-turn-${++turn}`;
  if (provider === "codex") {
    rpc(request.id, { turn: { id: active } });
    note("turn/started", { threadId: id, turn: { id: active } });
  } else if (provider === "claude") {
    if (turn === 1) write({ type: "system", subtype: "init", session_id: id, model: "contract-model" });
    write({ type: "command_lifecycle", state: "started", command_uuid: request.uuid, session_id: id });
  }
  else if (provider === "pi") write({ type: "agent_start" });
  else if (provider === "antigravity") write({ event: "init", conversation_id: id, init: { cwd: process.cwd(), tools: [], model: "contract-model" } });
  if (scenario === "crash") return setTimeout(() => process.exit(17), 20);
  if (scenario === "slow" || scenario === "hang") return;
  if ((scenario === "approval" || scenario === "question") && (provider === "codex" || provider === "claude")) {
    pendingReply = () => terminal();
    if (provider === "codex") write({ jsonrpc: "2.0", id: 9001,
      method: scenario === "approval" ? "item/commandExecution/requestApproval" : "item/tool/requestUserInput",
      params: scenario === "approval" ? { threadId: id, turnId: active, itemId: "tool-1", command: "echo contract", cwd: process.cwd() }
        : { threadId: id, turnId: active, itemId: "question-1", questions: [{ id: "q1", header: "Choice", question: "Choose", options: [{ label: "yes" }] }] } });
    else write({ type: "control_request", request_id: "input-1", request: {
      subtype: "can_use_tool", tool_name: scenario === "approval" ? "Bash" : "AskUserQuestion", tool_use_id: "tool-1",
      input: scenario === "approval" ? { command: "echo contract" } : { questions: [{ header: "Choice", question: "Choose", options: [{ label: "yes" }] }] },
    } });
    return;
  }
  if (scenario === "duplicate") {
    const original = active;
    terminal();
    active = original;
    terminal();
  } else terminal();
}

if (process.argv.includes("--version")) { console.log(provider === "codex" ? "codex-cli 0.1.0" : "1.0.0"); process.exit(0); }
if (process.argv.includes("--help")) { console.log("--print --input-format stream-json --output-format stream-json --resume --conversation --mode"); process.exit(0); }
if (process.argv.includes("generate-json-schema")) process.exit(1);
process.on("SIGINT", () => { terminal(true); if (provider === "cursor") process.exit(130); });
if (provider === "gemini" || provider === "copilot") {
  const acp = await import("@agentclientprotocol/sdk");
  const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
  new acp.AgentSideConnection(connection => ({
    initialize: async () => { if (scenario === "startup_hang") await new Promise(() => {}); return { protocolVersion: acp.PROTOCOL_VERSION, agentCapabilities: { loadSession: true } }; },
    newSession: async () => ({ sessionId: id, modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } }),
    loadSession: async () => ({}), setSessionMode: async () => ({}), authenticate: async () => ({}),
    cancel: async () => { active?.(); },
    prompt: async params => {
      if (scenario === "crash") { setTimeout(() => process.exit(17), 20); return new Promise(() => {}); }
      if (scenario === "slow" || scenario === "hang") return new Promise(resolve => { active = () => { active = null; resolve({ stopReason: "cancelled" }); }; });
      if (scenario === "approval") await connection.requestPermission({ sessionId: id, toolCall: { toolCallId: "t1", title: "echo contract", kind: "execute", status: "pending" }, options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Deny", kind: "reject_once" }] });
      await connection.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "contract done" } } });
      return { stopReason: "end_turn" };
    },
  }), stream);
} else if (provider === "cursor") {
  process.stdin.resume();
  process.stdin.on("end", () => {
    if (scenario === "crash") return process.exit(17);
    if (scenario === "slow" || scenario === "hang") return setInterval(() => {}, 1000);
    write({ type: "system", subtype: "init", session_id: id, model: "contract-model" });
    write({ type: "result", subtype: "success", result: "contract done", is_error: false, session_id: id });
  });
} else createInterface({ input: process.stdin }).on("line", line => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (pendingReply && (request.type === "control_response" || request.id === 9001)) { const done = pendingReply; pendingReply = null; done(); return; }
  if (scenario === "startup_hang" && request.method === "initialize") return;
  if (provider === "codex") {
    if (request.method === "thread/start" || request.method === "thread/resume") return rpc(request.id, { thread: { id } });
    if (request.method === "turn/start") return begin(request);
    if (request.method === "turn/interrupt") { rpc(request.id, {}); return terminal(true); }
    if (request.method && request.id !== undefined) return rpc(request.id, {});
  } else if (provider === "claude") {
    if (request.type === "control_request") {
      if (request.request?.subtype === "interrupt") return terminal(true);
      return write({ type: "control_response", response: { request_id: request.request_id, subtype: "success", response: {} } });
    }
    if (request.type === "user") begin(request);
  } else if (provider === "pi") {
    if (request.type === "prompt") begin(request);
    else if (request.type === "abort") terminal(true);
    else write({ type: "response", id: request.id, command: request.type, success: true, data: {} });
  } else if (provider === "antigravity" && request.event === "user") begin(request);
});
