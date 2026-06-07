/**
 * Guardrail gateway - a local DLP firewall between an AI agent and an LLM provider.
 *
 * Hono owns the HTTP API and proxy routing. The domain logic stays in small modules:
 * extraction, classification, audit storage, policy decisions, and live metrics.
 */
import { serve } from "@hono/node-server";
import { AuditStore } from "./audit.js";
import { createGatewayApp } from "./app.js";
import { loadConfig } from "./config.js";
import { Metrics } from "./metrics.js";

function log(message: string): void {
  process.stdout.write(`[guardrail] ${message}\n`);
}

const config = loadConfig();
const metrics = new Metrics(config.metrics.intervalMs);
const audit = new AuditStore(config.audit);
const app = createGatewayApp(config, metrics, audit, log);

serve({ fetch: app.fetch, port: config.port }, () => {
  log(
    `mode: ${config.mode}  |  listening on :${config.port}  |  ` +
      `upstream: ${config.upstream.anthropic} / ${config.upstream.openai}`,
  );
  log(`dashboard: ${config.dashboardUrl}`);
});
