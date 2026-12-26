import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { expect } from "vitest";
import type { ControlResult } from "../../src/index.js";

/**
 * A model server for tests that run the real CLIs. It answers the OpenAI
 * Responses, OpenAI chat and Anthropic protocols, so a real Codex, Claude Code,
 * OpenCode or Pi runs whole turns with no account, network or inference.
 *
 * A prompt containing HOLD keeps its turn running until release() or until the
 * CLI hangs up. Each such prompt needs its own words. A request for structured output gets {"answer":"yes"}.
 */
export interface FakeModel {
  url: string;
  requests: FakeModelRequest[];
  /** Resolves with the first request, past or future, that matches. */
  waitFor(matches: (request: FakeModelRequest) => boolean): Promise<FakeModelRequest>;
  /** Answer the next request that offers this tool by calling it. Several wait their turn. With a `namespace`, call it even though it isn't
   * offered: Codex lists some tools only once the model searches for them. */
  callTool(name: string, input: object, namespace?: string): void;
  /** What Claude's goal judge answers, in order. The last one repeats. */
  judgeGoal(...verdicts: { ok: boolean; reason: string; impossible?: boolean }[]): void;
  /** Keep the next answer waiting, for a turn whose prompt isn't ours to word. */
  holdNext(): void;
  /** Let held turns finish. */
  release(): void;
  close(): Promise<void>;
}

export interface FakeModelRequest {
  body: Record<string, any>;
  /** The conversation the CLI sent, as JSON, to check what the model could see. */
  conversation: string;
}

interface FakeToolCall { name: string; input: object; namespace?: string }

const STRUCTURED = { answer: "yes" };
const STRUCTURED_TOOL = "StructuredOutput";
/** One transparent pixel. */
export const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
export const ANSWER_SCHEMA = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false };

export async function startFakeModel(): Promise<FakeModel> {
  const requests: FakeModelRequest[] = [];
  const waiters = new Set<(request: FakeModelRequest) => void>();
  let released: () => void = () => {};
  let gate = new Promise<void>((resolve) => { released = resolve; });
  const heldBefore = new Set<string>();
  const nextTools: FakeToolCall[] = [];
  let verdicts: object[] = [{ ok: true, reason: "done" }];
  let holdNext = false;
  let count = 0;

  const server = createServer((req, res) => void answer(req, res).catch(() => res.destroy()));
  async function answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    const json = (value: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    const path = (req.url ?? "").split("?")[0]!;
    const responses = path.endsWith("/responses"), anthropic = path.endsWith("/messages"), chat = path.endsWith("/chat/completions");
    if (path.endsWith("/count_tokens")) return json({ input_tokens: 10 });
    if (req.method !== "POST" || !(responses || anthropic || chat)) return json({ data: [], models: [] });

    const body = JSON.parse(raw) as Record<string, any>;
    const messages = (body["input"] ?? body["messages"]) as any[];
    const request = { body, conversation: JSON.stringify(messages) };
    // An unfinished Codex goal starts turns as fast as this answers them.
    if (requests.length >= 200) { res.writeHead(400); res.end("too many requests for one test file"); return; }
    requests.push(request);
    for (const waiter of waiters) waiter(request);

    const id = `fake_${++count}`;
    const tools = JSON.stringify(body["tools"] ?? []);
    const last = messages.at(-1);
    let tool: FakeToolCall | null = tools.includes(`"${STRUCTURED_TOOL}"`) && !/tool_result|"role":"tool"/.test(JSON.stringify(last)) ? { name: STRUCTURED_TOOL, input: STRUCTURED } : null;
    const offered = nextTools.findIndex((next) => next.namespace || tools.includes(`"${next.name}"`));
    if (offered >= 0) tool = nextTools.splice(offered, 1)[0]!;
    const judging = anthropic && /stop.?condition|hook condition|evaluating a (stop )?hook/i.test(JSON.stringify([body["system"] ?? "", last]));
    const verdict = judging ? (verdicts.length > 1 ? verdicts.shift() : verdicts[0]) : null;
    const text = verdict ? JSON.stringify(verdict) : body["text"]?.format?.type === "json_schema" ? JSON.stringify(STRUCTURED) : `reply ${count}`;
    // Each HOLD prompt holds one turn. Later requests carry it along as history.
    const holding = body["stream"] && !judging ? (request.conversation.match(/HOLD[\w ]*/g) ?? []).filter((prompt) => !heldBefore.has(prompt)) : [];
    const held = holdNext && body["stream"] === true && !judging;
    if (held) holdNext = false;
    const hold = async (tick: () => void) => {
      if (holding.length === 0 && !held) return;
      const gone = new Promise<void>((resolve) => res.once("close", resolve));
      tick();
      await Promise.race([gate, gone]);
      for (const prompt of holding) heldBefore.add(prompt);
    };

    const usage = { input_tokens: 10, output_tokens: 2 };
    if (anthropic && !body["stream"]) {
      return json({ id, type: "message", role: "assistant", model: body["model"], content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage });
    }
    if (chat && !body["stream"]) {
      return json({ id, object: "chat.completion", created: 1, model: body["model"], choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }] });
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const event = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);

    if (responses) {
      const item = { type: "message", role: "assistant", id: `msg_${id}` };
      const delta = (value: string) => event("response.output_text.delta", { item_id: item.id, output_index: 0, content_index: 0, delta: value });
      event("response.created", { response: { id, object: "response", status: "in_progress", output: [] } });
      if (tool) {
        event("response.output_item.done", { output_index: 0, item: { type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name: tool.name, ...(tool.namespace ? { namespace: tool.namespace } : {}), arguments: JSON.stringify(tool.input) } });
      } else {
        event("response.output_item.added", { output_index: 0, item: { ...item, content: [] } });
        await hold(() => delta("holding "));
        delta(text);
        event("response.output_item.done", { output_index: 0, item: { ...item, content: [{ type: "output_text", text, annotations: [] }] } });
      }
      event("response.completed", { response: { id, object: "response", status: "completed", output: [], usage: { ...usage, total_tokens: 12, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
    } else if (anthropic) {
      event("message_start", { message: { id, type: "message", role: "assistant", model: body["model"], content: [], stop_reason: null, stop_sequence: null, usage } });
      const delta = (value: object) => event("content_block_delta", { index: 0, delta: value });
      event("content_block_start", { index: 0, content_block: tool ? { type: "tool_use", id: `toolu_${id}`, name: tool.name, input: {} } : { type: "text", text: "" } });
      await hold(() => delta({ type: "text_delta", text: "holding " }));
      delta(tool ? { type: "input_json_delta", partial_json: JSON.stringify(tool.input) } : { type: "text_delta", text });
      event("content_block_stop", { index: 0 });
      event("message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage });
      event("message_stop", {});
    } else {
      const chunk = (delta: object, finish: string | null = null) => res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model: body["model"], choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      chunk({ role: "assistant", content: "" });
      await hold(() => chunk({ content: "holding " }));
      chunk(tool ? { tool_calls: [{ index: 0, id: `call_${id}`, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.input) } }] } : { content: text });
      chunk({}, tool ? "tool_calls" : "stop");
      res.write("data: [DONE]\n\n");
    }
    res.end();
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    waitFor: (matches) => {
      const found = requests.find(matches);
      if (found) return Promise.resolve(found);
      return new Promise((resolve) => {
        const waiter = (request: FakeModelRequest) => { if (matches(request)) { waiters.delete(waiter); resolve(request); } };
        waiters.add(waiter);
      });
    },
    callTool: (name, input, namespace) => { nextTools.push({ name, input, ...(namespace ? { namespace } : {}) }); },
    holdNext: () => { holdNext = true; },
    judgeGoal: (...next) => { verdicts = next; },
    release: () => { released(); gate = new Promise<void>((resolve) => { released = resolve; }); },
    close: () => new Promise((resolve) => { released(); server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

/** Set by `pnpm test:real-controls`. */
export const REAL_CONTROLS = process.env["AGENTEX_REAL_CONTROLS"] === "1";

/** Whether a real CLI is here to test. Never starts it when the suite is off. */
export function installed(command: string, major?: number): boolean {
  if (!REAL_CONTROLS) return false;
  try {
    const version = execFileSync(command, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 20_000 });
    return major === undefined || version.match(/(\d+)\.\d+\.\d+/)?.[1] === String(major);
  } catch { return false; }
}

/** Fresh folders, removed afterwards, so nothing touches the person's own config or conversations. */
export async function sandbox(): Promise<{ home: string; cwd: string; remove(): Promise<void> }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agentex-real-")));
  const home = await mkdtemp(join(root, "home-")), cwd = await mkdtemp(join(root, "cwd-"));
  return { home, cwd, remove: () => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) };
}

/** The value of a control that worked, or a failure that shows what it said. */
export function ok<T>(result: ControlResult<T>): T {
  expect(result).toMatchObject({ status: "ok" });
  return (result as { value: T }).value;
}
