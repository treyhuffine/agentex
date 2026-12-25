/**
 * Runs the installed Claude Code against a local fake API and checks what the
 * model is told: the effort, and whether Ultracode is on. No account, no
 * network, no tokens. Needs Claude Code 2.1.284+.
 *
 *   pnpm --dir packages/agent smoke:ultracode
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getProvider } from '../src/index.js';
import type { ProviderConfig } from '../src/types.js';

interface Seen { effort: string | undefined; speed: string; on: boolean }
const seen: Seen[] = [];
/** The notices Claude Code adds to the conversation as the switch changes. The last one stands. */
const lastNotice = (conversation: string) =>
  conversation.lastIndexOf('Ultracode is on: ') > conversation.lastIndexOf('Ultracode is off ');
const server = createServer((request, response) => {
  let body = '';
  request.on('data', chunk => { body += chunk; }).on('end', () => {
    if (!request.url?.includes('/messages') || request.url.includes('count_tokens')) {
      response.setHeader('content-type', 'application/json');
      response.end('{"input_tokens":1}');
      return;
    }
    const parsed = JSON.parse(body);
    // Only the chat itself. Titles and other side requests carry no tools.
    if (parsed.tools?.length) seen.push({
      effort: parsed.output_config?.effort,
      speed: parsed.speed ?? 'standard',
      on: lastNotice(JSON.stringify(parsed.messages)),
    });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (event: Record<string, unknown>) => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    send({ type: 'message_start', message: { id: `msg_${seen.length}`, type: 'message', role: 'assistant', model: parsed.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    send({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } });
    send({ type: 'content_block_stop', index: 0 });
    send({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } });
    send({ type: 'message_stop' });
    response.end();
  });
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address() as { port: number };
const dir = await mkdtemp(join(tmpdir(), 'agentex-ultracode-smoke-'));
const home = join(dir, 'claude'); await mkdir(home);

const context = (config: ProviderConfig, sessionId: string | null) => ({
  cwd: dir,
  sessionParams: sessionId ? { sessionId } : null,
  env: { CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK: '1' },
  config: { model: 'opus', skipPermissions: true, timeoutSec: 60, endpoint: { baseUrl: `http://127.0.0.1:${port}`, apiKey: 'local-test-only' }, extraArgs: ['--strict-mcp-config'], ...config },
});
async function turn(transport: string, config: ProviderConfig, resume: string | null): Promise<{ id: string; request: Seen }> {
  const before = seen.length;
  let id: string | null | undefined;
  if (transport === 'execute') {
    const result = await getProvider('claude').execute({ ...context(config, resume), prompt: 'Reply OK' });
    assert.equal(result.status, 'completed', result.errorMessage ?? undefined);
    id = result.sessionParams?.sessionId as string | undefined;
  } else {
    const session = await getProvider('claude').createSession!(context(config, resume));
    try {
      const result = await (await session.send('Reply OK')).result;
      assert.equal(result.status, 'completed', result.errorMessage ?? undefined);
      id = session.sessionId;
    } finally { await session.close(); }
  }
  assert(id, 'Claude must return a resumable session id');
  const request = seen[before];
  assert(request, 'Claude made no chat request to the local API');
  return { id, request };
}

try {
  for (const transport of ['execute', 'session']) {
    let id: string | null = null;
    // One chat, resumed each time, so every row also proves the previous choice doesn't stick.
    const steps: Array<[ProviderConfig, string, boolean]> = [
      [{ effort: 'high', ultracode: true }, 'high', true],
      [{ effort: 'high', ultracode: false }, 'high', false],
      [{ effort: 'max', ultracode: true }, 'max', true],
      // Opus 5.6 has no Fast on the Anthropic API, so these name one that does.
      [{ model: 'claude-opus-5-5', effort: 'low', ultracode: true, serviceTier: 'fast' }, 'low', true],
      [{ model: 'claude-opus-5-5', effort: 'low', ultracode: false, serviceTier: 'default' }, 'low', false],
      [{ effort: 'ultra' }, 'xhigh', true],
      // The CLI's own shorthand turns it on over the setting, so an explicit off must not send it.
      [{ effort: 'ultracode', ultracode: false }, 'xhigh', false],
    ];
    for (const [config, effort, on] of steps) {
      const { id: next, request }: { id: string; request: Seen } = await turn(transport, config, id);
      if (id) assert.equal(next, id);
      id = next;
      const label = `${transport} ${JSON.stringify(config)}`;
      assert.deepEqual({ effort: request.effort, on: request.on }, { effort, on }, label);
      assert.equal(request.speed, config.serviceTier === 'fast' ? 'fast' : 'standard', label);
      console.log(`PASS ${label}`);
    }
  }
  const models = await getProvider('claude').listModels!({});
  for (const model of models) assert.equal(typeof model.supportsUltracode, 'boolean', `${model.id} says whether it supports Ultracode`);
  assert(!models.some(model => model.supportedEfforts?.includes('ultra')), 'Ultracode is not an effort');
  console.log(`PASS discovery ${models.map(model => `${model.id}=${model.supportsUltracode}`).join(' ')}`);
} finally {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
}
