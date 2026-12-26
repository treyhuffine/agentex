import type { ExecutionContext, ExecutionResult, ProviderConfig } from "../types.js";
import { uuidv7 } from "./uuid.js";

const refusal = (name: string): string => `${name} doesn't support output schemas. Remove outputSchema, or use a provider that does`;

/** A provider without structured output refuses a schema, rather than quietly answering in prose. */
export function assertNoOutputSchema(name: string, config: ProviderConfig | undefined): void {
  if (config?.outputSchema !== undefined) throw new Error(refusal(name));
}

/** The same for a one-shot run, which reports it as a failed result before anything starts. */
export async function withoutOutputSchema(name: string, ctx: ExecutionContext, run: (ctx: ExecutionContext) => Promise<ExecutionResult>): Promise<ExecutionResult> {
  if (ctx.config?.outputSchema === undefined) return run(ctx);
  const now = new Date().toISOString();
  ctx.onLifecycle?.({ phase: "error", message: refusal(name) });
  return {
    runId: ctx.runId ?? uuidv7(), exitCode: null, signal: null, status: "failed", startedAt: now, completedAt: now, durationMs: 0,
    errorMessage: refusal(name), errorCode: "unsupported_configuration", costUsd: null, model: null, summary: null,
    sessionParams: null, sessionDisplayId: null, clearSession: false, billingType: null,
  };
}

/** The JSON a provider answered with, for providers that return it only as text. */
export function parseStructuredOutput(summary: string | null): { structuredOutput?: unknown } {
  if (summary === null) return {};
  try { return { structuredOutput: JSON.parse(summary) as unknown }; } catch { return {}; }
}
