import { ControlFailure, nativeRefusal } from "../../control-plane.js";
import type { OpenCodeClient } from "./client.js";
import { rec, v2ErrorMessage } from "./v2.js";

/** What one server's API contract offers. */
export interface OpenCodeFeatures {
  forkAtTurn: boolean;
  revert: boolean;
  stopTask: boolean;
  /** OpenCode 1 takes a JSON Schema with each message. */
  messageSchema: boolean;
}

const MAX_SCHEMA_DEPTH = 20;
const DOCUMENT_TIMEOUT_MS = 10_000;

/** Read the features out of a server's OpenAPI document, following its local references. */
export function openCodeFeatures(document: unknown): OpenCodeFeatures {
  const root = rec(document);
  const paths = rec(root["paths"]);
  const resolve = (node: unknown): Record<string, unknown> => {
    let value = rec(node);
    const visited = new Set<string>();
    while (typeof value["$ref"] === "string") {
      const ref = value["$ref"];
      if (!ref.startsWith("#/") || visited.has(ref)) return {};
      visited.add(ref);
      let target: unknown = root;
      for (const key of ref.slice(2).split("/")) target = rec(target)[key.replace(/~1/g, "/").replace(/~0/g, "~")];
      value = rec(target);
    }
    return value;
  };
  /** Does this schema, or any alternative inside it, match? */
  const some = (node: unknown, matches: (schema: Record<string, unknown>) => boolean, depth = 0): boolean => {
    if (depth > MAX_SCHEMA_DEPTH) return false;
    const schema = resolve(node);
    return matches(schema) || ["anyOf", "oneOf", "allOf"].some((key) =>
      Array.isArray(schema[key]) && (schema[key] as unknown[]).some((part) => some(part, matches, depth + 1)));
  };
  const property = (schema: Record<string, unknown>, name: string): unknown => rec(schema["properties"])[name];
  const has = (path: string, method: string): boolean => Boolean(rec(paths[path])[method]);
  const takes = (path: string, name: string, matches: (schema: Record<string, unknown>) => boolean = () => true): boolean => {
    const body = rec(rec(resolve(rec(rec(paths[path])["post"])["requestBody"])["content"])["application/json"])["schema"];
    return some(body, (schema) => property(schema, name) !== undefined && some(property(schema, name), matches));
  };
  const jsonSchemaFormat = (schema: Record<string, unknown>): boolean => {
    const type = resolve(property(schema, "type"));
    return property(schema, "schema") !== undefined
      && (type["const"] === "json_schema" || Array.isArray(type["enum"]) && type["enum"].includes("json_schema"));
  };
  return {
    forkAtTurn: takes("/api/session/{sessionID}/fork", "before") || takes("/session/{sessionID}/fork", "messageID"),
    // `files` is what keeps a revert to the conversation alone.
    revert: takes("/api/session/{sessionID}/revert/stage", "files") && has("/api/session/{sessionID}/revert/commit", "post"),
    stopTask: has("/api/experimental/job", "get") && has("/api/experimental/job/{id}/cancel", "post"),
    messageSchema: takes("/session/{sessionID}/message", "format", jsonSchemaFormat),
  };
}

const features = new WeakMap<OpenCodeClient, Promise<OpenCodeFeatures>>();

/** A server's features. Its document is large, so it's read once per server. A failure is retried next time. */
export function readOpenCodeFeatures(client: OpenCodeClient, v2: boolean): Promise<OpenCodeFeatures> {
  const known = features.get(client);
  if (known) return known;
  const reading = client.json<unknown>(v2 ? "/openapi.json" : "/doc", { signal: AbortSignal.timeout(DOCUMENT_TIMEOUT_MS) })
    .then(openCodeFeatures);
  features.set(client, reading);
  reading.catch(() => features.delete(client));
  return reading;
}

export type OpenCodeRequest = (path: string, init?: RequestInit) => Promise<unknown>;

/** Control requests to one server, with its refusals turned into outcomes. */
export function openCodeRequest(client: OpenCodeClient, signal: AbortSignal): OpenCodeRequest {
  return async (path, init = {}) => {
    const response = await client.request(path, { ...init, signal });
    const body: unknown = await response.json().catch(() => null);
    if (response.ok) return body;
    const error = rec(body);
    const reason = v2ErrorMessage(error) || v2ErrorMessage(error["data"]) || `OpenCode request failed (${response.status})`;
    if (error["_tag"] === "MessageNotFoundError") throw new ControlFailure({ status: "rejected", code: "invalid_boundary", reason });
    if (error["_tag"] === "SessionNotFoundError" || error["name"] === "NotFoundError") throw new ControlFailure({ status: "rejected", code: "not_found", reason });
    if (error["_tag"] === "SessionBusyError") throw new ControlFailure({ status: "rejected", code: "busy", reason });
    if (response.status === 405 || response.status === 404 && !error["_tag"]) throw new ControlFailure({ status: "unsupported", reason: "This OpenCode version doesn't have this operation" });
    // Any other 4xx was turned down before it ran. A 5xx might not have been.
    if (response.status < 500) throw nativeRefusal(reason);
    throw new Error(reason);
  };
}
