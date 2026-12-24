import type { ControlCapabilities } from "./control-plane.js";
import type { TurnResult } from "./types.js";

export type MessagePart =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "url"; url: string } | { type: "base64"; data: string; mediaType: string } | { type: "file"; path: string } };

/** What `session.send()` takes besides a plain string. */
export interface SessionMessage {
  content: readonly MessagePart[];
  /** JSON Schema for this turn's answer. Only where `structuredOutput` is `"message"`. */
  outputSchema?: Record<string, unknown>;
}

/** `send()` refused a message before anything reached the provider. Branch on `code`. */
export class SessionMessageError extends Error {
  constructor(readonly code: "unsupported_message" | "invalid_message", message: string) {
    super(message);
    this.name = "SessionMessageError";
  }
}

/** What a session's transport accepts, from its control capabilities. */
export type MessageSupport = Pick<ControlCapabilities, "imageSources" | "structuredOutput">;

/**
 * Check a message against what this session takes. Every part is checked before
 * any is sent, so an unsupported image never goes out as text alone.
 */
export function checkMessage(message: string | SessionMessage, supports: MessageSupport): SessionMessage {
  if (typeof message === "string") return { content: [{ type: "text", text: message }] };
  if (!Array.isArray(message?.content) || message.content.length === 0) {
    throw new SessionMessageError("invalid_message", "Message content must not be empty");
  }
  for (const part of message.content) {
    if (part.type === "text") continue;
    if (part.type !== "image") throw new SessionMessageError("invalid_message", "Unknown message part");
    if (!supports.imageSources.includes(part.source.type)) {
      throw new SessionMessageError("unsupported_message", `This session does not take images by ${part.source.type}`);
    }
  }
  if (message.outputSchema && supports.structuredOutput !== "message") {
    throw new SessionMessageError("unsupported_message", supports.structuredOutput === "session"
      ? "This provider fixes its output schema when the session starts. Set config.outputSchema, or change it with restartSession()"
      : "This session does not support structured output");
  }
  return message;
}

/** The result of a send its caller gave up before it went out. The provider never sees it. */
export function unsentTurn(): TurnResult {
  return { summary: null, costUsd: null, status: "aborted", errorCode: "aborted", errorMessage: "Turn was aborted before it was sent" };
}

/** The text parts alone, one per line. */
export function messageText(message: SessionMessage): string {
  return message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
}
