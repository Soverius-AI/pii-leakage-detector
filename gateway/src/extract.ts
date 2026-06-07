/**
 * Pull the human-readable prompt text out of an outbound LLM request body so the
 * DLP classifier can inspect it. Supports the two wire formats the gateway sees:
 *   - Anthropic Messages API:  POST /v1/messages      { system, messages[] }
 *   - OpenAI Chat Completions: POST /v1/chat/completions { messages[] }
 *
 * Both put prompt text in `messages[].content`, which is either a plain string
 * or an array of content blocks ({ type: "text", text } for Anthropic,
 * { type: "text", text } / { type: "input_text", text } for OpenAI). Anthropic
 * additionally carries a top-level `system` (string or block array).
 */

export type Wire = "anthropic" | "openai";

/** Flatten any string | block[] content shape into a single string. */
function flattenContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === "string") return block;
        if (block && typeof block === "object") {
          const b = block as Record<string, unknown>;
          // Anthropic/OpenAI text blocks, plus tool_result content.
          if (typeof b.text === "string") return b.text;
          if (typeof b.content === "string") return b.content;
          if (Array.isArray(b.content)) return flattenContent(b.content);
        }
        return "";
      })
      .join("\n");
  }
  return "";
}

/** Extract all prompt text (system + every message) from a request body. */
export function extractPromptText(body: unknown, wire: Wire): string {
  if (!body || typeof body !== "object") return "";
  const b = body as Record<string, unknown>;
  const parts: string[] = [];

  // Anthropic carries system at the top level; OpenAI uses a system message.
  if (wire === "anthropic" && b.system != null) {
    parts.push(flattenContent(b.system));
  }

  // Chat Completions / Anthropic Messages: messages[].content
  if (Array.isArray(b.messages)) {
    for (const msg of b.messages) {
      if (msg && typeof msg === "object") {
        parts.push(flattenContent((msg as Record<string, unknown>).content));
      }
    }
  }

  // OpenAI Responses API (used by tools like Codex): `instructions` + `input`
  // (input is a string or an array of message-shaped items).
  if (b.instructions != null) parts.push(flattenContent(b.instructions));
  if (typeof b.input === "string") {
    parts.push(b.input);
  } else if (Array.isArray(b.input)) {
    for (const item of b.input) {
      if (typeof item === "string") parts.push(item);
      else if (item && typeof item === "object") {
        parts.push(flattenContent((item as Record<string, unknown>).content));
      }
    }
  }

  return parts.filter(Boolean).join("\n").trim();
}

/** Map a request path to its wire format, or null if it isn't an LLM call. */
export function wireForPath(path: string): Wire | null {
  path = path.split("?", 1)[0] ?? path;
  if (path.endsWith("/v1/messages")) return "anthropic";
  if (path.endsWith("/v1/chat/completions")) return "openai";
  if (path.endsWith("/v1/responses")) return "openai"; // OpenAI Responses API (Codex)
  return null;
}
