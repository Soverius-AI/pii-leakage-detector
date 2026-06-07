/**
 * In-memory audit store for DLP incidents, plus an in-process pub/sub so the live
 * dashboard can stream new incidents over SSE.
 *
 * Incidents are kept in memory only (capped to the configured maximum) and
 * are lost on restart — by design, so the raw prompts (which may contain the
 * leaked secret) never touch disk.
 */
import type { AuditConfig } from "./config.js";

export interface IncidentInput {
  wire: string;
  host: string;
  mode: "monitor" | "block";
  /** Whether the policy WOULD block this (it's only actually blocked in block mode). */
  wouldBlock: boolean;
  categories: string[];
  sources: string[];
  evidence: string[];
  excerpt: string;
  /** The FULL prompt that triggered the incident (sensitive — in memory only). */
  prompt: string;
}

export interface Incident extends IncidentInput {
  id: number;
  ts: string;
}

type Sub = (i: Incident) => void;

export class AuditStore {
  private readonly incidents: Incident[] = [];
  private readonly subscribers = new Set<Sub>();
  private nextId = 1;

  constructor(private readonly config: AuditConfig) {}

  /** Subscribe to new incidents; returns an unsubscribe fn (for SSE clients). */
  subscribe(cb: Sub): () => void {
    this.subscribers.add(cb);
    return () => this.subscribers.delete(cb);
  }

  recordIncident(i: IncidentInput): Incident {
    const incident: Incident = { id: this.nextId++, ts: new Date().toISOString(), ...i };
    this.incidents.push(incident);
    if (this.incidents.length > this.config.maxIncidents) this.incidents.shift();

    for (const cb of this.subscribers) {
      try {
        cb(incident);
      } catch {
        /* a slow/broken SSE client must not break recording */
      }
    }
    return incident;
  }

  /** Most recent incidents first. */
  listIncidents(limit = this.config.listLimit): Incident[] {
    return this.incidents.slice(-limit).reverse();
  }

  /** Drop every recorded incident (the dashboard "clear" action). */
  clearIncidents(): void {
    this.incidents.length = 0;
  }

  stats(): { total: number; byCategory: Record<string, number> } {
    const byCategory: Record<string, number> = {};
    for (const incident of this.incidents) {
      for (const category of incident.categories) {
        byCategory[category] = (byCategory[category] ?? 0) + 1;
      }
    }
    return { total: this.incidents.length, byCategory };
  }
}
