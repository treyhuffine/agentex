import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import type { SessionContext } from "../../types.js";
import { buildEnv } from "../../utils/env.js";

export interface ClaudeHistorySdk {
  moduleUrl: string;
  fork: boolean;
  snapshot: boolean;
}

// Standalone SDK history methods do not spawn Claude or perform inference. A
// worker scopes CLAUDE_CONFIG_DIR and other environment overrides to this session
// instead of mutating process.env in a host serving several accounts.
const WORKER = `
let input = "";
for await (const chunk of process.stdin) input += chunk;
try {
  const request = JSON.parse(input);
  const sdk = await import(request.moduleUrl);
  let value;
  if (request.method === "probe") value = { fork: typeof sdk.forkSession === "function", snapshot: typeof sdk.getSessionMessages === "function" };
  else if (request.method === "forkSession" || request.method === "getSessionMessages") {
    if (typeof sdk[request.method] !== "function") throw new Error("Native SDK method not supported: " + request.method);
    value = await sdk[request.method](request.sessionId, request.options);
  } else throw new Error("Unknown history worker method");
  process.stdout.write(JSON.stringify({ ok: true, value }));
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
  process.exitCode = 1;
}
`;

/** @internal Exported to test worker deadlines and per-session environment isolation. */
export function runClaudeHistoryWorker(
  ctx: SessionContext,
  moduleUrl: string,
  method: "probe" | "forkSession" | "getSessionMessages",
  sessionId?: string,
  options?: Record<string, unknown>,
  timeoutMs = 10_000,
): Promise<unknown> {
  if (ctx.signal?.aborted) return Promise.reject(new Error("Session was aborted"));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", WORKER], {
      cwd: ctx.cwd ?? process.cwd(), env: buildEnv(ctx.env), stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    let outputBytes = 0;
    let settled = false;
    const finish = (error?: Error, value?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", abort);
      if (error) {
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          const cleanupDeadline = setTimeout(() => reject(error), 1000);
          cleanupDeadline.unref();
          child.once("close", () => { clearTimeout(cleanupDeadline); reject(error); });
          child.kill("SIGKILL");
        } else reject(error);
      } else resolve(value);
    };
    const abort = () => finish(new Error("Session was aborted"));
    const timer = setTimeout(() => finish(new Error(`Claude history ${method} timed out`)), timeoutMs);
    timer.unref();
    ctx.signal?.addEventListener("abort", abort, { once: true });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      outputBytes += Buffer.byteLength(chunk);
      output += chunk;
      if (outputBytes > 64 * 1024 * 1024) finish(new Error("Claude native history exceeds the 64 MiB read limit"));
    });
    // Drain diagnostics without forwarding native transcript contents to logs.
    child.stderr.resume();
    child.on("error", error => finish(error));
    child.on("close", () => {
      if (settled) return;
      try {
        const response = JSON.parse(output) as { ok?: boolean; error?: string; value?: unknown };
        if (!response.ok) finish(new Error(response.error || "Claude history worker failed"));
        else finish(undefined, response.value);
      } catch { finish(new Error("Claude history worker returned an invalid response")); }
    });
    child.stdin.on("error", error => finish(error));
    child.stdin.end(JSON.stringify({ moduleUrl, method, sessionId, options }));
  });
}

export async function discoverClaudeHistorySdk(ctx: SessionContext): Promise<ClaudeHistorySdk | null> {
  let moduleUrl: string;
  try { moduleUrl = pathToFileURL(createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk")).href; }
  catch { return null; }
  try {
    const result = await runClaudeHistoryWorker(ctx, moduleUrl, "probe") as { fork?: boolean; snapshot?: boolean };
    return { moduleUrl, fork: result.fork === true, snapshot: result.snapshot === true };
  } catch { return null; }
}
