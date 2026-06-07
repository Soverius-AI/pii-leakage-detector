export interface MetricsSnapshot {
  processed: number;
  processing: number;
}

export interface MetricsFrame extends MetricsSnapshot {
  kind: "metrics";
  t: number;
}

type MetricsSubscriber = (frame: MetricsFrame) => void;

export class Metrics {
  private processed = 0;
  private processing = 0;
  private readonly subscribers = new Set<MetricsSubscriber>();

  constructor(intervalMs: number) {
    setInterval(() => this.broadcast(), intervalMs).unref();
  }

  snapshot(): MetricsSnapshot {
    return {
      processed: this.processed,
      processing: this.processing,
    };
  }

  frame(): MetricsFrame {
    return {
      kind: "metrics",
      t: Date.now(),
      ...this.snapshot(),
    };
  }

  subscribe(subscriber: MetricsSubscriber): () => void {
    this.subscribers.add(subscriber);
    return () => this.subscribers.delete(subscriber);
  }

  async track<T>(work: () => Promise<T>): Promise<T> {
    this.processing++;
    this.broadcast();
    try {
      return await work();
    } finally {
      this.processing--;
      this.processed++;
      this.broadcast();
    }
  }

  private broadcast(): void {
    const frame = this.frame();
    for (const subscriber of this.subscribers) {
      try {
        subscriber(frame);
      } catch {
        /* a slow SSE client must not break metrics collection */
      }
    }
  }
}
