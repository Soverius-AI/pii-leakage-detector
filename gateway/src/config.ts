import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Wire } from "./extract.js";

export type Mode = "monitor" | "block";

export interface GatewayConfig {
  port: number;
  mode: Mode;
  upstream: Record<Wire, string>;
  dashboardPath: string;
  dashboardUrl: string;
  classifier: ClassifierConfig;
  audit: AuditConfig;
  metrics: MetricsConfig;
  events: EventsConfig;
}

export interface ClassifierConfig {
  baseURL: string;
  model: string;
  apiKey: string;
  enabled: boolean;
  blockLabels: string[];
  blockCategories: string[];
  chunkChars: number;
  maxChunks: number;
  chunkOverlap: number;
  timeoutMs: number;
  maxTokens: number;
  temperature: number;
}

export interface AuditConfig {
  maxIncidents: number;
  listLimit: number;
}

export interface MetricsConfig {
  intervalMs: number;
}

export interface EventsConfig {
  retryMs: number;
}

const HERE = dirname(fileURLToPath(import.meta.url));

const EnvSchema = z.object({
  GUARDRAIL_PORT: z.coerce.number().int().positive().default(8081),
  GUARDRAIL_MODE: z.enum(["monitor", "block"]).default("monitor").catch("monitor"),
  GUARDRAIL_PUBLIC_URL: z.string().url().optional(),
  ANTHROPIC_UPSTREAM: z.string().url().default("https://api.anthropic.com"),
  OPENAI_UPSTREAM: z.string().url().default("https://api.openai.com"),
  CLASSIFIER_BASE_URL: z.string().url().default("http://localhost:1234/v1"),
  CLASSIFIER_MODEL: z.string().default("pii-classifier"),
  CLASSIFIER_API_KEY: z.string().default("none"),
  CLASSIFIER_BLOCK_LABELS: z.string().default("Unsafe,Controversial"),
  CLASSIFIER_BLOCK_CATEGORIES: z.string().default("PII"),
  GUARDRAIL_MODEL: z.string().default("on"),
  GUARDRAIL_CHUNK_CHARS: z.coerce.number().int().positive().default(6000),
  GUARDRAIL_MAX_CHUNKS: z.coerce.number().int().positive().default(12),
  GUARDRAIL_CHUNK_OVERLAP: z.coerce.number().int().nonnegative().default(200),
  CLASSIFIER_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  CLASSIFIER_MAX_TOKENS: z.coerce.number().int().positive().default(128),
  CLASSIFIER_TEMPERATURE: z.coerce.number().min(0).max(2).default(0),
  GUARDRAIL_MAX_INCIDENTS: z.coerce.number().int().positive().default(1000),
  GUARDRAIL_INCIDENT_LIST_LIMIT: z.coerce.number().int().positive().default(200),
  GUARDRAIL_METRICS_INTERVAL_MS: z.coerce.number().int().positive().default(1000),
  GUARDRAIL_SSE_RETRY_MS: z.coerce.number().int().positive().default(2000),
});

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const parsed = EnvSchema.parse(env);
  return {
    port: parsed.GUARDRAIL_PORT,
    mode: parsed.GUARDRAIL_MODE,
    upstream: {
      anthropic: parsed.ANTHROPIC_UPSTREAM,
      openai: parsed.OPENAI_UPSTREAM,
    },
    dashboardPath: join(HERE, "../public/dashboard.html"),
    dashboardUrl: parsed.GUARDRAIL_PUBLIC_URL ?? `http://localhost:${parsed.GUARDRAIL_PORT}/`,
    classifier: {
      baseURL: parsed.CLASSIFIER_BASE_URL,
      model: parsed.CLASSIFIER_MODEL,
      apiKey: parsed.CLASSIFIER_API_KEY,
      enabled: parsed.GUARDRAIL_MODEL !== "off",
      blockLabels: splitCsv(parsed.CLASSIFIER_BLOCK_LABELS),
      blockCategories: splitCsv(parsed.CLASSIFIER_BLOCK_CATEGORIES),
      chunkChars: parsed.GUARDRAIL_CHUNK_CHARS,
      maxChunks: parsed.GUARDRAIL_MAX_CHUNKS,
      chunkOverlap: parsed.GUARDRAIL_CHUNK_OVERLAP,
      timeoutMs: parsed.CLASSIFIER_TIMEOUT_MS,
      maxTokens: parsed.CLASSIFIER_MAX_TOKENS,
      temperature: parsed.CLASSIFIER_TEMPERATURE,
    },
    audit: {
      maxIncidents: parsed.GUARDRAIL_MAX_INCIDENTS,
      listLimit: parsed.GUARDRAIL_INCIDENT_LIST_LIMIT,
    },
    metrics: {
      intervalMs: parsed.GUARDRAIL_METRICS_INTERVAL_MS,
    },
    events: {
      retryMs: parsed.GUARDRAIL_SSE_RETRY_MS,
    },
  };
}

function splitCsv(value: string): string[] {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}
