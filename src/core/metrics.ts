import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import path from 'node:path';
import type { Queryable } from '../db/db.js';
import { queueStats } from '../engine/jobs.js';
import { slotUse } from '../engine/sandbox-housekeeping.js';
import { ROOT } from '../paths.js';
import { errorType, log } from './log.js';

/**
 * Prometheus metrics, on a port of their own (DITTOLY_METRICS_PORT) that is never the portal's, so a
 * reverse proxy in front of the portal cannot expose them. Counts and timings only: no names, ids,
 * inputs or anything a run handled. Counters belong to this process (Prometheus adds servers up);
 * gauges about the whole organization (runs waiting, the job queue) are read from the database.
 */

type Labels = Record<string, string>;
const key = (labels: Labels) => JSON.stringify(Object.entries(labels).sort(([a], [b]) => a.localeCompare(b)));
const fmtLabels = (labels: Labels) => {
  const parts = Object.entries(labels).map(([k, v]) => `${k}="${v.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"')}"`);
  return parts.length ? `{${parts.join(',')}}` : '';
};
const num = (n: number) => (Number.isFinite(n) ? String(n) : n > 0 ? '+Inf' : '-Inf');

class Counter {
  private readonly values = new Map<string, { labels: Labels; value: number }>();
  constructor(
    readonly name: string,
    readonly help: string,
  ) {}
  inc(labels: Labels = {}, by = 1): void {
    const k = key(labels);
    const cur = this.values.get(k);
    if (cur) cur.value += by;
    else this.values.set(k, { labels, value: by });
  }
  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    for (const { labels, value } of this.values.values()) lines.push(`${this.name}${fmtLabels(labels)} ${num(value)}`);
    return lines.join('\n');
  }
  reset(): void {
    this.values.clear();
  }
}

class Histogram {
  private readonly values = new Map<string, { labels: Labels; buckets: number[]; sum: number; count: number }>();
  constructor(
    readonly name: string,
    readonly help: string,
    private readonly bounds: number[],
  ) {}
  observe(labels: Labels, value: number): void {
    const k = key(labels);
    let cur = this.values.get(k);
    if (!cur) {
      cur = { labels, buckets: this.bounds.map(() => 0), sum: 0, count: 0 };
      this.values.set(k, cur);
    }
    this.bounds.forEach((b, i) => {
      if (value <= b) cur!.buckets[i]!++;
    });
    cur.sum += value;
    cur.count++;
  }
  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const { labels, buckets, sum, count } of this.values.values()) {
      this.bounds.forEach((b, i) => lines.push(`${this.name}_bucket${fmtLabels({ ...labels, le: num(b) })} ${buckets[i]}`));
      lines.push(`${this.name}_bucket${fmtLabels({ ...labels, le: '+Inf' })} ${count}`);
      lines.push(`${this.name}_sum${fmtLabels(labels)} ${sum}`);
      lines.push(`${this.name}_count${fmtLabels(labels)} ${count}`);
    }
    return lines.join('\n');
  }
  reset(): void {
    this.values.clear();
  }
}

const gauge = (name: string, help: string, rows: { labels?: Labels; value: number }[]) =>
  [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, ...rows.map((r) => `${name}${fmtLabels(r.labels ?? {})} ${num(r.value)}`)].join('\n');

/** What this process counts as it works. */
export const metrics = {
  runsFinished: new Counter('dittoly_runs_finished_total', 'Runs that ended, by how they ended.'),
  httpRequests: new Counter('dittoly_http_requests_total', 'Requests to the portal and API, by method, route and status class.'),
  httpDuration: new Histogram('dittoly_http_request_duration_seconds', 'How long requests took, by method and route.', [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]),
  jobsDone: new Counter('dittoly_jobs_processed_total', 'Background jobs this process ran, by kind and outcome.'),
  jobDuration: new Histogram('dittoly_job_duration_seconds', 'How long background jobs ran, by kind.', [0.05, 0.25, 1, 5, 15, 60, 300, 900]),
  aiTokens: new Counter('dittoly_ai_tokens_total', 'AI tokens used, by provider and direction.'),
};

/** For tests: start counting from zero. */
export function resetMetrics(): void {
  for (const m of Object.values(metrics)) m.reset();
}

const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();
const startedAt = Date.now() / 1000;

let version = '0.0.0';
try {
  version = (JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string }).version;
} catch {
  // Unknown version: the info line still says the process is up.
}

/** The whole exposition: this process's counters, its health, and the organization's queue read now. */
export async function renderMetrics(db: Queryable, o: { mode: string; codeSandboxes: number }): Promise<string> {
  const parts: string[] = [gauge('dittoly_info', 'This server: its version and mode.', [{ labels: { version, mode: o.mode }, value: 1 }])];
  for (const m of Object.values(metrics)) parts.push(m.render());

  const mem = process.memoryUsage();
  const cpu = process.cpuUsage();
  parts.push(
    gauge('process_resident_memory_bytes', 'Resident memory of this process.', [{ value: mem.rss }]),
    gauge('nodejs_heap_used_bytes', 'V8 heap in use.', [{ value: mem.heapUsed }]),
    [`# HELP process_cpu_seconds_total CPU time this process used.`, `# TYPE process_cpu_seconds_total counter`, `process_cpu_seconds_total ${(cpu.user + cpu.system) / 1e6}`].join('\n'),
    gauge('process_start_time_seconds', 'When this process started (Unix time).', [{ value: Math.floor(startedAt) }]),
    gauge('nodejs_eventloop_lag_p99_seconds', 'Event loop delay, 99th percentile since the last scrape.', [{ value: loopDelay.percentile(99) / 1e9 }]),
  );
  loopDelay.reset();

  let dbUp = 1;
  try {
    const active = (await db.query<{ status: string; n: number }>(
      `SELECT status, count(*)::int AS n FROM runs WHERE status IN ('running', 'waiting', 'paused') GROUP BY status`,
    )).rows;
    parts.push(gauge('dittoly_runs_active', 'Runs not finished yet, by status (whole organization).', ['running', 'waiting', 'paused'].map((s) => ({ labels: { status: s }, value: active.find((a) => a.status === s)?.n ?? 0 }))));
    const waits = (await db.query<{ reason: string; n: number }>(
      `SELECT coalesce(wait_reason, 'other') AS reason, count(*)::int AS n FROM runs WHERE status = 'waiting' GROUP BY 1`,
    )).rows;
    parts.push(gauge('dittoly_runs_waiting', 'Waiting runs by what they wait for (a sign-off, a form, a sandbox, ...).', waits.map((w) => ({ labels: { reason: w.reason }, value: w.n }))));
    const q = await queueStats(db);
    parts.push(
      gauge('dittoly_jobs', 'Background jobs by state (whole organization).', (['waiting', 'scheduled', 'running', 'failed'] as const).map((s) => ({ labels: { state: s }, value: q[s] }))),
      gauge('dittoly_jobs_oldest_wait_seconds', 'How long the oldest due job has waited.', [{ value: q.oldestWaitSeconds ?? 0 }]),
    );
    const s = await slotUse(db, o.codeSandboxes);
    parts.push(
      gauge('dittoly_sandbox_slots', 'Code sandbox slots for app and fix steps.', [{ labels: { state: 'total' }, value: s.slots }, { labels: { state: 'busy' }, value: s.busy }]),
      gauge('dittoly_sandbox_waiting_runs', 'Runs waiting for a free code sandbox.', [{ value: s.waiting }]),
    );
  } catch (err) {
    dbUp = 0;
    log.warn('metrics_db_failed', { errorType: errorType(err) });
  }
  parts.push(gauge('dittoly_database_up', 'Whether the database answered this scrape.', [{ value: dbUp }]));
  return `${parts.join('\n')}\n`;
}

/** The metrics listener: GET /metrics only, on its own host and port. */
export function startMetricsServer(o: { host: string; port: number; db: Queryable; mode: string; codeSandboxes: number }): Promise<Server> {
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || (req.url ?? '').split('?')[0] !== '/metrics') {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found\n');
      return;
    }
    renderMetrics(o.db, o).then(
      (body) => res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' }).end(body),
      () => res.writeHead(500, { 'content-type': 'text/plain' }).end('error\n'),
    );
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port, o.host, () => resolve(server));
  });
}
