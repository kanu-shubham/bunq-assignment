import { monitorEventLoopDelay, performance } from "node:perf_hooks";

/**
 * Minimal Prometheus client: counters, gauges and histograms, rendered in the
 * text exposition format at GET /metrics. (prom-client does this in production;
 * writing it once shows what a histogram really is.)
 *
 * Latency rule: never report averages. A 50 ms average can hide a 2 s p99, and
 * at scale the p99 IS the user experience (a page that makes 20 backend calls
 * hits a p99 on most loads). Histograms let you compute any percentile later.
 */
type Labels = Record<string, string | number>;
const key = (l: Labels = {}) => Object.keys(l).sort().map(k => `${k}="${String(l[k]).replace(/["\\\n]/g, "_")}"`).join(",");

abstract class Metric {
  constructor(readonly name: string, readonly help: string, readonly type: string) {}
  abstract render(): string[];
}

export class Counter extends Metric {
  private v = new Map<string, number>();
  constructor(name: string, help: string) { super(name, help, "counter"); }
  inc(labels?: Labels, n = 1) { const k = key(labels); this.v.set(k, (this.v.get(k) ?? 0) + n); }
  get(labels?: Labels) { return this.v.get(key(labels)) ?? 0; }
  render() { return [...this.v].map(([k, v]) => `${this.name}${k ? `{${k}}` : ""} ${v}`); }
}

export class Gauge extends Metric {
  private v = new Map<string, number>();
  constructor(name: string, help: string, private collect?: (g: Gauge) => void) { super(name, help, "gauge"); }
  set(v: number, labels?: Labels) { this.v.set(key(labels), v); }
  inc(labels?: Labels, n = 1) { const k = key(labels); this.v.set(k, (this.v.get(k) ?? 0) + n); }
  dec(labels?: Labels, n = 1) { this.inc(labels, -n); }
  get(labels?: Labels) { return this.v.get(key(labels)) ?? 0; }
  render() { this.collect?.(this); return [...this.v].map(([k, v]) => `${this.name}${k ? `{${k}}` : ""} ${v}`); }
}

export const LATENCY_BUCKETS = [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

export class Histogram extends Metric {
  private series = new Map<string, { counts: number[]; sum: number; count: number }>();
  constructor(name: string, help: string, readonly buckets = LATENCY_BUCKETS) { super(name, help, "histogram"); }

  observe(value: number, labels?: Labels) {
    const k = key(labels);
    let s = this.series.get(k);
    if (!s) { s = { counts: new Array(this.buckets.length).fill(0), sum: 0, count: 0 }; this.series.set(k, s); }
    for (let i = 0; i < this.buckets.length; i++) if (value <= this.buckets[i]!) s.counts[i]!++;
    s.sum += value; s.count++;
  }

  /** Returns a stop function that records elapsed seconds (uses a monotonic clock, not Date.now). */
  startTimer(labels?: Labels) {
    const t0 = performance.now();
    return (extra?: Labels) => { const s = (performance.now() - t0) / 1000; this.observe(s, { ...labels, ...extra }); return s; };
  }

  /** Same estimate as PromQL histogram_quantile(): linear interpolation inside the bucket. */
  quantile(q: number, labels?: Labels): number | null {
    const s = this.series.get(key(labels));
    if (!s || s.count === 0) return null;
    const rank = q * s.count;
    let prevCount = 0, prevBound = 0;
    for (let i = 0; i < this.buckets.length; i++) {
      const c = s.counts[i]!;
      if (c >= rank) return prevBound + (this.buckets[i]! - prevBound) * ((rank - prevCount) / Math.max(1, c - prevCount));
      prevCount = c; prevBound = this.buckets[i]!;
    }
    return this.buckets.at(-1)!;
  }

  render() {
    const out: string[] = [];
    for (const [k, s] of this.series) {
      const lp = k ? `${k},` : "";
      this.buckets.forEach((b, i) => out.push(`${this.name}_bucket{${lp}le="${b}"} ${s.counts[i]}`));
      out.push(`${this.name}_bucket{${lp}le="+Inf"} ${s.count}`, `${this.name}_sum${k ? `{${k}}` : ""} ${s.sum}`, `${this.name}_count${k ? `{${k}}` : ""} ${s.count}`);
    }
    return out;
  }
}

export class Registry {
  private metrics = new Map<string, Metric>();
  private reg<T extends Metric>(m: T): T {
    const existing = this.metrics.get(m.name);
    if (existing) return existing as T; // idempotent: services can ask for the same metric twice
    this.metrics.set(m.name, m);
    return m;
  }
  counter(name: string, help: string) { return this.reg(new Counter(name, help)); }
  gauge(name: string, help: string, collect?: (g: Gauge) => void) { return this.reg(new Gauge(name, help, collect)); }
  histogram(name: string, help: string, buckets?: number[]) { return this.reg(new Histogram(name, help, buckets)); }
  render(): string {
    const lines: string[] = [];
    for (const m of this.metrics.values()) lines.push(`# HELP ${m.name} ${m.help}`, `# TYPE ${m.name} ${m.type}`, ...m.render());
    return lines.join("\n") + "\n";
  }
}

/**
 * Process health metrics every service exposes. Event-loop delay is THE Node
 * metric: if the loop is blocked for 200 ms (a big JSON.parse, a sync crypto call,
 * a tight loop), every in-flight request on this process waits 200 ms.
 */
export function registerProcessMetrics(r: Registry) {
  const loop = monitorEventLoopDelay({ resolution: 10 });
  loop.enable();
  let lastElu = performance.eventLoopUtilization();
  r.gauge("nodejs_eventloop_delay_p99_seconds", "Event loop delay p99 since last scrape", g => {
    g.set(loop.percentile(99) / 1e9); r.gauge("nodejs_eventloop_delay_max_seconds", "").set(loop.max / 1e9); loop.reset();
  });
  r.gauge("nodejs_eventloop_delay_max_seconds", "Event loop delay max since last scrape");
  r.gauge("nodejs_eventloop_utilization", "Share of time the event loop was busy since last scrape", g => {
    const now = performance.eventLoopUtilization(); g.set(performance.eventLoopUtilization(now, lastElu).utilization); lastElu = now;
  });
  r.gauge("process_resident_memory_bytes", "RSS", g => g.set(process.memoryUsage().rss));
  r.gauge("nodejs_heap_used_bytes", "V8 heap used", g => g.set(process.memoryUsage().heapUsed));
  return loop;
}
