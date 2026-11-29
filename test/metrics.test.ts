import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { loadConfig } from '../src/config.js';
import { metrics, renderMetrics, resetMetrics, startMetricsServer } from '../src/core/metrics.js';
import { approvedReleaseFlow, approveExampleModules, giveAllCredentials, makeWorld, releaseInputs, type World } from './helpers.js';

/** Prometheus metrics: counts and timings only, on a port of their own that only this machine reaches by default. */
let w: World;
beforeAll(async () => {
  w = await makeWorld();
  await approveExampleModules(w);
  await giveAllCredentials(w, w.alice);
  resetMetrics();
});
afterAll(async () => w.db.end());

const line = (text: string, name: string) => text.split('\n').find((l) => l.startsWith(name));
const value = (text: string, name: string) => Number(line(text, name)?.split(' ').at(-1));

describe('metrics', () => {
  it('counts finished runs and reads what is waiting from the database', async () => {
    const v = await approvedReleaseFlow(w);
    const runId = await w.app.engine.startRun(v.id, w.alice.id, releaseInputs);
    await w.app.worker.drain();
    const text = await renderMetrics(w.db, { mode: 'local', codeSandboxes: 1 });
    // The release waits for its sign-off.
    expect(value(text, 'dittoly_runs_active{status="waiting"}')).toBeGreaterThanOrEqual(1);
    expect(value(text, 'dittoly_runs_waiting{reason="approval"}')).toBeGreaterThanOrEqual(1);
    await w.app.engine.cancel(runId, w.alice);
    await w.app.worker.drain();
    const after = await renderMetrics(w.db, { mode: 'local', codeSandboxes: 1 });
    expect(value(after, 'dittoly_runs_finished_total{status="cancelled"}')).toBe(1);
    expect(value(after, 'dittoly_database_up')).toBe(1);
    expect(line(after, 'dittoly_info')).toMatch(/^dittoly_info\{version="\d+\.\d+\.\d+",mode="local"\} 1$/);
    expect(after).toMatch(/^dittoly_jobs\{state="waiting"\} \d+$/m);
    expect(after).toMatch(/^dittoly_jobs_processed_total\{kind="[a-z_]+",outcome="done"\} \d+$/m);
    expect(after).toMatch(/^dittoly_sandbox_slots\{state="total"\} 1$/m);
    expect(after).toMatch(/^process_resident_memory_bytes \d+$/m);
    // Nothing about who or what: no run, Flow or member ids.
    for (const id of [runId, v.id, v.flowId, w.alice.id]) expect(after).not.toContain(id);
  });

  it('counts requests by route template, never by URL', async () => {
    const api = buildServer(w.app);
    const runs = (await w.db.query<{ id: string }>(`SELECT id FROM runs LIMIT 1`)).rows;
    await api.inject({ method: 'GET', url: `/api/runs/${runs[0]!.id}`, headers: { authorization: `Bearer ${w.tokens.alice}` } });
    await api.inject({ method: 'GET', url: '/health' });
    await api.close();
    const text = await renderMetrics(w.db, { mode: 'local', codeSandboxes: 1 });
    expect(text).toContain('dittoly_http_requests_total{method="GET",route="/api/runs/:id",status="2xx"} 1');
    expect(text).toMatch(/dittoly_http_request_duration_seconds_bucket\{method="GET",route="\/health",le="\+Inf"\} 1/);
    expect(text).not.toContain(runs[0]!.id);
  });

  it('counts AI tokens by provider and direction, and escapes label values', () => {
    metrics.aiTokens.inc({ provider: 'mock', direction: 'input' }, 120);
    metrics.aiTokens.inc({ provider: 'mock', direction: 'input' }, 30);
    metrics.httpRequests.inc({ method: 'GET', route: 'a"b\\c', status: '2xx' });
    const out = metrics.aiTokens.render() + metrics.httpRequests.render();
    expect(out).toContain('dittoly_ai_tokens_total{provider="mock",direction="input"} 150');
    expect(out).toContain('route="a\\"b\\\\c"');
  });

  it('listens only on its own port, answers only GET /metrics, and is off unless configured', async () => {
    const server = await startMetricsServer({ host: '127.0.0.1', port: 0, db: w.db, mode: 'local', codeSandboxes: 1 });
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain; version=0.0.4');
    expect(await res.text()).toContain('dittoly_database_up 1');
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${port}/metrics`, { method: 'POST' })).status).toBe(404);
    await new Promise<void>((r) => server.close(() => r()));
    // The portal never serves them.
    const api = buildServer(w.app);
    expect((await api.inject({ method: 'GET', url: '/metrics' })).body).not.toContain('dittoly_info');
    await api.close();

    const base = { DITTOLY_MODE: 'local', DATABASE_URL: 'postgres://x@127.0.0.1/x', DITTOLY_MASTER_KEY: Buffer.alloc(32, 7).toString('base64') };
    expect(loadConfig(base).metrics).toBeUndefined();
    expect(loadConfig({ ...base, DITTOLY_METRICS_PORT: '9464' }).metrics).toEqual({ host: '127.0.0.1', port: 9464 });
    expect(loadConfig({ ...base, DITTOLY_METRICS_PORT: '9464', DITTOLY_METRICS_HOST: '0.0.0.0' }).metrics).toEqual({ host: '0.0.0.0', port: 9464 });
  });
});
