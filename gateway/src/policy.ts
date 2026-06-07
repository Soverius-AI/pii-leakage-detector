import { z } from "zod";
import type { Verdict } from "./classifier.js";
import type { AuditStore } from "./audit.js";
import type { Mode } from "./config.js";
import type { Wire } from "./extract.js";

export const InspectRequestSchema = z.object({
  wire: z.enum(["anthropic", "openai"]),
  body: z.unknown(),
  mode: z.enum(["monitor", "block"]).optional(),
  host: z.string().optional(),
});

export type InspectRequest = z.infer<typeof InspectRequestSchema>;

interface IncidentContext {
  wire: Wire;
  host: string;
  mode: Mode;
  prompt: string;
}

export function effectiveMode(mode: Mode | undefined, fallback: Mode): Mode {
  return mode === "block" ? "block" : fallback;
}

export function recordLeak(verdict: Verdict, context: IncidentContext, audit: AuditStore): void {
  if (verdict.detections.length === 0) return;

  audit.recordIncident({
    wire: context.wire,
    host: context.host,
    mode: context.mode,
    wouldBlock: verdict.decision === "block",
    categories: unique(verdict.detections.map((d) => d.category)),
    sources: unique(verdict.detections.map((d) => d.source)),
    evidence: verdict.detections.map((d) => `${d.category}: ${d.evidence}`),
    excerpt: context.prompt.slice(0, 240),
    prompt: context.prompt,
  });
}

export function blockedErrorBody(wire: Wire, categories: string[]): unknown {
  const message =
    `Blocked by local DLP guardrail: prompt appears to contain sensitive data ` +
    `(${unique(categories).join(", ")}). The request was NOT sent to the provider.`;

  if (wire === "anthropic") {
    return { type: "error", error: { type: "dlp_blocked", message } };
  }

  return {
    error: {
      message,
      type: "dlp_blocked",
      code: "dlp_blocked",
    },
  };
}

export function detectionSummary(verdict: Verdict): string {
  return verdict.detections.map((d) => `${d.category}[${d.source}]`).join(", ");
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
