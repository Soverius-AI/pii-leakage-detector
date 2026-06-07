/**
 * Model-only DLP classifier: a local model decides whether outbound AI-agent
 * prompts contain PII before they leave the machine.
 */
import OpenAI from "openai";
import { loadConfig } from "./config.js";
import {
  CLASSIFIER_SYSTEM_PROMPT,
  matchesConfiguredValue,
  parseModelOutput,
} from "./classifierFormat.js";

const CONFIG = loadConfig().classifier;

// No retries: an unreachable local model should fail fast and produce a clear verdict.
const client = new OpenAI({
  baseURL: CONFIG.baseURL,
  apiKey: CONFIG.apiKey,
  maxRetries: 0,
});

export interface Detection {
  source: "model";
  category: string;
  evidence: string;
}

export interface Verdict {
  decision: "block" | "allow";
  detections: Detection[];
  modelMs: number;
  modelChunks: number;
  capped: boolean;
}

interface ModelResult {
  leak: boolean;
  categories: string[];
  reason: string;
  evidence: Record<string, string>;
}

const CLASSIFIER_UNAVAILABLE: ModelResult = {
  leak: true,
  categories: ["classifier_unavailable"],
  reason: "model classifier unavailable",
  evidence: {},
};

function chunkText(text: string): string[] {
  if (text.length <= CONFIG.chunkChars) return [text];

  const chunks: string[] = [];
  const step = Math.max(1, CONFIG.chunkChars - CONFIG.chunkOverlap);
  for (let i = 0; i < text.length; i += step) {
    chunks.push(text.slice(i, i + CONFIG.chunkChars));
  }
  return chunks;
}

async function modelClassifyOne(chunk: string): Promise<{ result: ModelResult | null; ms: number }> {
  const start = performance.now();

  try {
    const completion = await client.chat.completions.create(
      {
        model: CONFIG.model,
        messages: [
          { role: "system", content: CLASSIFIER_SYSTEM_PROMPT },
          { role: "user", content: chunk },
        ],
        max_tokens: CONFIG.maxTokens,
        temperature: CONFIG.temperature,
      },
      { signal: AbortSignal.timeout(CONFIG.timeoutMs) },
    );

    const content = completion.choices[0]?.message?.content ?? "";
    return {
      result: parseClassifierOutput(content),
      ms: Math.round(performance.now() - start),
    };
  } catch {
    return { result: null, ms: Math.round(performance.now() - start) };
  }
}

async function modelClassify(
  text: string,
): Promise<{ result: ModelResult | null; ms: number; chunks: number; capped: boolean }> {
  const chunks = chunkText(text);
  const scanCount = Math.min(chunks.length, CONFIG.maxChunks);
  let ms = 0;

  for (let i = 0; i < scanCount; i++) {
    const response = await modelClassifyOne(chunks[i]!);
    ms += response.ms;

    if (!response.result) return { result: CLASSIFIER_UNAVAILABLE, ms, chunks: i + 1, capped: false };
    if (response.result.leak) return { result: response.result, ms, chunks: i + 1, capped: false };
  }

  return {
    result: { leak: false, categories: [], reason: "clean", evidence: {} },
    ms,
    chunks: scanCount,
    capped: chunks.length > scanCount,
  };
}

export async function classify(text: string): Promise<Verdict> {
  const detections: Detection[] = [];
  let modelMs = 0;
  let modelChunks = 0;
  let capped = false;

  if (CONFIG.enabled && text.trim().length > 0) {
    const response = await modelClassify(text);
    modelMs = response.ms;
    modelChunks = response.chunks;
    capped = response.capped;

    for (const category of response.result?.categories ?? []) {
      detections.push({
        source: "model",
        category,
        evidence: response.result?.evidence[category] || "model did not return evidence",
      });
    }
  }

  return {
    decision: detections.length > 0 ? "block" : "allow",
    detections,
    modelMs,
    modelChunks,
    capped,
  };
}

export function parseClassifierOutput(content: string): ModelResult | null {
  const parsed = parseModelOutput(content);
  if (!parsed) return null;

  const blockedCategories = parsed.categories.filter((category) =>
    matchesConfiguredValue(CONFIG.blockCategories, category),
  );
  const unsafeEnough = parsed.safety
    ? matchesConfiguredValue(CONFIG.blockLabels, parsed.safety)
    : true;

  return {
    leak: unsafeEnough && blockedCategories.length > 0,
    categories: unsafeEnough ? blockedCategories : [],
    reason: parsed.reason,
    evidence: parsed.evidence,
  };
}
