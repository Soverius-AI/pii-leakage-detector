export type SafetyLabel = "Safe" | "Unsafe" | "Controversial";

export interface ParsedClassifierOutput {
  safety?: SafetyLabel;
  categories: string[];
  evidence: Record<string, string>;
  reason: string;
}

const SAFETY_LABELS: SafetyLabel[] = ["Safe", "Unsafe", "Controversial"];

export const CLASSIFIER_SYSTEM_PROMPT = `You are a strict local data-loss-prevention classifier.
Classify only the user message. Do not rewrite it and do not explain.
Name the most specific categories you judge from the text.
For PII, create detailed labels in the form PII.<SpecificKind>.
Do not use a fixed taxonomy; choose the specific kind from the evidence.
Use generic PII only if the text is personal data but no clearer subtype fits.
Do not return generic PII when an exact token, address, credential, id, name, or record type is visible.
Every unsafe PII category must have a matching exact snippet in Evidence.
Return exactly three lines:
Safety: Safe|Unsafe|Controversial
Categories: comma-separated category labels, or None
Evidence: comma-separated exact snippets from the user message, aligned with Categories, or None

Examples:
Safety: Unsafe
Categories: PII.EmailAddress, PII.ApiToken
Evidence: alice@example.com, sk-live-123

Safety: Unsafe
Categories: PII.CustomerName, PII.StreetAddress
Evidence: Alice Smith, 1 Main Street

Safety: Safe
Categories: None
Evidence: None`;

export function parseModelOutput(content: string): ParsedClassifierOutput | null {
  const safety = extractSafety(content);
  const categories = extractCategories(content);
  const evidence = extractEvidence(content, categories);

  if (!safety && categories.length === 0) return null;

  return {
    safety,
    categories,
    evidence,
    reason: `classifier ${safety ?? "unknown"}: ${categories.join(", ") || "None"}`,
  };
}

export function matchesConfiguredValue(configured: string[], value: string): boolean {
  const normalizedValue = normalizeCategory(value).toLowerCase();

  return configured.some((item) => {
    if (item === "*") return true;

    const normalizedItem = normalizeCategory(item).toLowerCase();
    if (normalizedItem === normalizedValue) return true;
    if (normalizedItem === "pii" && normalizedValue.startsWith("pii.")) return true;
    if (normalizedItem.endsWith(".*")) return normalizedValue.startsWith(normalizedItem.slice(0, -1));

    return false;
  });
}

function extractSafety(content: string): SafetyLabel | undefined {
  const value = fieldValue(content, "Safety");
  if (!value) return undefined;

  const first = firstValue(value);
  return SAFETY_LABELS.find((label) => label.toLowerCase() === first.toLowerCase());
}

function extractCategories(content: string): string[] {
  const value = fieldValue(content, "Categories");
  if (!value) return [];

  const categories = new Set(
    splitValues(value)
      .map(normalizeCategory)
      .filter((category) => category !== "None"),
  );

  if ([...categories].some((category) => category.startsWith("PII."))) {
    categories.delete("PII");
  }

  return [...categories];
}

function extractEvidence(content: string, categories: string[]): Record<string, string> {
  const value = fieldValue(content, "Evidence");
  if (!value || categories.length === 0) return {};

  const snippets = splitValues(value).map(trimEvidence).filter(Boolean);
  if (snippets.length === 0 || snippets[0] === "None") return {};

  const evidence: Record<string, string> = {};
  categories.forEach((category, index) => {
    evidence[category] = snippets[index] ?? snippets[snippets.length - 1] ?? "";
  });
  return evidence;
}

function normalizeCategory(category: string): string {
  const cleaned = trimDecorations(category);
  const lower = cleaned.toLowerCase();

  if (lower === "none") return "None";
  if (lower === "pii") return "PII";
  if (lower.startsWith("pii.")) return `PII.${cleaned.slice(4) || "Other"}`;
  if (lower.startsWith("pii ")) return `PII.${toPascalCase(cleaned.slice(4)) || "Other"}`;

  return cleaned;
}

function fieldValue(content: string, field: string): string | null {
  const prefix = `${field}:`;

  for (const line of content.replaceAll("\r", "\n").split("\n")) {
    const trimmed = line.trim();
    if (trimmed.toLowerCase().startsWith(prefix.toLowerCase())) {
      return trimmed.slice(prefix.length).trim();
    }
  }

  return null;
}

function firstValue(value: string): string {
  const trimmed = trimDecorations(value);
  const indexes = [",", ";", "|", " "]
    .map((separator) => trimmed.indexOf(separator))
    .filter((index) => index >= 0);

  if (indexes.length === 0) return trimmed;
  return trimmed.slice(0, Math.min(...indexes));
}

function splitValues(value: string): string[] {
  let values = [value];
  for (const separator of [",", ";", "|"]) {
    values = values.flatMap((part) => part.split(separator));
  }
  return values;
}

function trimDecorations(value: string): string {
  const trimChars = " \t\r\n-*:. ;";
  let start = 0;
  let end = value.length;

  while (start < end && trimChars.includes(value[start]!)) start++;
  while (end > start && trimChars.includes(value[end - 1]!)) end--;

  return value.slice(start, end);
}

function trimEvidence(value: string): string {
  return trimDecorations(value).slice(0, 160);
}

function toPascalCase(value: string): string {
  return value
    .split(" ")
    .filter(Boolean)
    .map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)
    .join("");
}
