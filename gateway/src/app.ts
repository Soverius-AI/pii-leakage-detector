import { readFileSync } from "node:fs";
import { Hono } from "hono";
import type { Context } from "hono";
import { proxy } from "hono/proxy";
import { streamSSE } from "hono/streaming";
import { classify } from "./classifier.js";
import type { AuditStore } from "./audit.js";
import type { GatewayConfig } from "./config.js";
import { extractPromptText, wireForPath, type Wire } from "./extract.js";
import { Metrics } from "./metrics.js";
import {
  blockedErrorBody,
  detectionSummary,
  effectiveMode,
  InspectRequestSchema,
  recordLeak,
} from "./policy.js";

type Logger = (message: string) => void;

const JSON_HEADERS = { "content-type": "application/json" };
const CORS_JSON_HEADERS = {
  ...JSON_HEADERS,
  "access-control-allow-origin": "*",
};
const PROXY_HEADER_BLOCKLIST = new Set([
  "connection",
  "content-length",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export function createGatewayApp(
  config: GatewayConfig,
  metrics: Metrics,
  audit: AuditStore,
  log: Logger,
): Hono {
  const app = new Hono();
  const dashboard = readFileSync(config.dashboardPath, "utf8");

  app.get("/", (c) => html(dashboard));
  app.get("/dashboard", (c) => html(dashboard));

  app.get("/health", () => json({ status: "ok", mode: config.mode }));

  app.get("/incidents", () =>
    json(
      {
        mode: config.mode,
        metrics: metrics.snapshot(),
        stats: audit.stats(),
        incidents: audit.listIncidents(),
      },
      200,
      true,
    ),
  );

  app.post("/clear", () => {
    audit.clearIncidents();
    return json({ cleared: true }, 200, true);
  });

  app.get("/events", (c) => {
    c.header("access-control-allow-origin", "*");
    return streamSSE(c, async (stream) => {
      const writeIncident = audit.subscribe((incident) => {
        void stream
          .writeSSE({ data: JSON.stringify({ kind: "incident", ...incident }) })
          .catch(() => stream.abort());
      });
      const writeMetrics = metrics.subscribe((frame) => {
        void stream.writeSSE({ data: JSON.stringify(frame) }).catch(() => stream.abort());
      });

      await stream.writeSSE({
        event: "hello",
        retry: config.events.retryMs,
        data: JSON.stringify({ mode: config.mode }),
      });
      await stream.writeSSE({ data: JSON.stringify(metrics.frame()) });

      try {
        await waitForAbort(stream);
      } finally {
        writeIncident();
        writeMetrics();
      }
    });
  });

  app.post("/inspect", async (c) => {
    const raw = await parseJsonBody(c);
    if (!raw.ok) return json({ error: "invalid JSON body" }, 400);

    const parsed = InspectRequestSchema.safeParse(raw.value);
    if (!parsed.success) return json({ error: "invalid inspect body" }, 400);

    const { wire, body, host, mode } = parsed.data;
    const prompt = extractPromptText(body, wire);
    const verdict = await metrics.track(() => classify(prompt));
    const inspectionMode = effectiveMode(mode, "monitor");
    const blocked = inspectionMode === "block" && verdict.decision === "block";

    recordLeak(
      verdict,
      {
        wire,
        host: host ?? "via-proxy",
        mode: inspectionMode,
        prompt,
      },
      audit,
    );

    logInspection(wire, inspectionMode, verdict, blocked, log);
    return json({ ...verdict, blocked });
  });

  app.all("*", (c) => handleProviderRequest(c, config, metrics, audit, log));

  app.onError((error) => {
    log(`error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    return json({ error: "gateway error" }, 502);
  });

  return app;
}

async function handleProviderRequest(
  c: Context,
  config: GatewayConfig,
  metrics: Metrics,
  audit: AuditStore,
  log: Logger,
): Promise<Response> {
  const url = new URL(c.req.url);
  const path = url.pathname;
  const wire = wireForPath(path);
  const targetWire = wire ?? "anthropic";
  const target = upstreamUrl(config, targetWire, url);
  const method = c.req.method;

  if (!wire || method !== "POST") {
    const body = method === "GET" || method === "HEAD" ? undefined : await c.req.raw.text();
    return forward(c, target, body);
  }

  const rawBody = await c.req.raw.text();
  const parsed = parseJson(rawBody);
  if (!parsed.ok) return json({ error: "invalid JSON body" }, 400);

  const prompt = extractPromptText(parsed.value, wire);
  const host = new URL(config.upstream[wire]).host;

  if (config.mode === "monitor") {
    void metrics
      .track(() => classify(prompt))
      .then((verdict) => {
        recordLeak(verdict, { wire, host, mode: "monitor", prompt }, audit);
        if (verdict.detections.length > 0) {
          log(`MONITOR ${wire} - incident recorded - ${detectionSummary(verdict)}`);
        }
      })
      .catch((error) => log(`classify error: ${error}`));

    return forward(c, target, rawBody);
  }

  const started = performance.now();
  const verdict = await metrics.track(() => classify(prompt));
  const totalMs = Math.round(performance.now() - started);
  recordLeak(verdict, { wire, host, mode: "block", prompt }, audit);

  if (verdict.decision === "block") {
    log(`BLOCK ${wire} - ${detectionSummary(verdict)} (total ${totalMs}ms)`);
    return json(blockedErrorBody(wire, verdict.detections.map((d) => d.category)), 403);
  }

  log(`ALLOW ${wire} - clean (model ${verdict.modelMs}ms, total ${totalMs}ms)`);
  return forward(c, target, rawBody);
}

function upstreamUrl(config: GatewayConfig, wire: Wire, url: URL): string {
  return `${config.upstream[wire]}${url.pathname}${url.search}`;
}

function forward(c: Context, target: string, body: string | undefined): Promise<Response> {
  return proxy(target, {
    raw: c.req.raw,
    body,
    headers: proxyHeaders(c.req.raw.headers),
  });
}

function proxyHeaders(headers: Headers): Record<string, string> {
  const forwarded: Record<string, string> = {};
  headers.forEach((value, key) => {
    if (!PROXY_HEADER_BLOCKLIST.has(key.toLowerCase())) {
      forwarded[key] = value;
    }
  });
  return forwarded;
}

async function parseJsonBody(c: Context): Promise<{ ok: true; value: unknown } | { ok: false }> {
  try {
    return { ok: true, value: await c.req.json() };
  } catch {
    return { ok: false };
  }
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

function logInspection(
  wire: Wire,
  mode: "monitor" | "block",
  verdict: Awaited<ReturnType<typeof classify>>,
  blocked: boolean,
  log: Logger,
): void {
  const categories = verdict.detections.map((d) => d.category).join(", ");
  const suffix = categories ? ` (${categories})` : "";
  log(`INSPECT ${wire} ${mode} - ${blocked ? "blocked" : verdict.decision}${suffix}`);
}

function html(body: string): Response {
  return new Response(body, { status: 200, headers: { "content-type": "text/html" } });
}

function json(body: unknown, status = 200, cors = false): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: cors ? CORS_JSON_HEADERS : JSON_HEADERS,
  });
}

function waitForAbort(stream: { onAbort(listener: () => void): void }): Promise<void> {
  return new Promise((resolve) => stream.onAbort(resolve));
}
