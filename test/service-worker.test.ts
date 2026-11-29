import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

/** The phone's service worker (web/public/sw.js), run with stand-ins for the browser's objects. */
const source = readFileSync(path.resolve(import.meta.dirname, '..', 'web', 'public', 'sw.js'), 'utf8');

function worker(fetchAnswer: (url: string, init: RequestInit) => Promise<Response>, windows: { url: string }[] = []) {
  const listeners = new Map<string, (e: unknown) => void>();
  const shown: { title: string; options: Record<string, unknown> }[] = [];
  const opened: string[] = [];
  const fetched: { url: string; init: RequestInit }[] = [];
  const focused: string[] = [];
  const self = {
    addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, fn),
    skipWaiting: () => undefined,
    registration: { showNotification: async (title: string, options: Record<string, unknown>) => void shown.push({ title, options }) },
    clients: {
      claim: async () => undefined,
      matchAll: async () => windows.map((w) => ({ url: w.url, focus: async () => void focused.push(w.url), navigate: async (u: string) => ({ url: u, focus: async () => void focused.push(u) }) })),
      openWindow: async (u: string) => void opened.push(u),
    },
  };
  vm.runInNewContext(source, {
    self,
    URL,
    JSON,
    Promise,
    Boolean,
    String,
    Error,
    fetch: async (url: string, init: RequestInit) => {
      fetched.push({ url, init });
      return fetchAnswer(url, init);
    },
  });
  const fire = async (type: string, event: Record<string, unknown>) => {
    let wait: Promise<unknown> = Promise.resolve();
    listeners.get(type)!({ ...event, waitUntil: (p: Promise<unknown>) => (wait = p) });
    await wait;
  };
  const push = (data: unknown) => fire('push', { data: { json: () => (typeof data === 'string' ? JSON.parse(data) : data) } });
  const click = (options: Record<string, unknown>, action = '') => fire('notificationclick', { action, notification: { tag: options.tag, data: options.data, close: () => undefined } });
  return { shown, opened, fetched, focused, push, click };
}

describe('service worker', () => {
  it('shows a pushed notification; a sign-off gets Approve and Open', async () => {
    const w = worker(async () => new Response('{}'));
    await w.push({ title: 'Dittoly', body: 'One of your runs failed.', tag: 'n1', open: '/m' });
    expect(w.shown[0]).toMatchObject({ title: 'Dittoly', options: { body: 'One of your runs failed.', tag: 'n1', actions: [], requireInteraction: false } });
    await w.push({ title: 'Dittoly', body: 'A step is waiting. Approve "signoff"?', tag: 'n2', open: '/m#offer=x', offer: { id: '6f1c2d3e-0000-4000-8000-000000000001', summary: 'Approve "signoff"?' } });
    expect((w.shown[1]!.options.actions as { action: string }[]).map((a) => a.action)).toEqual(['approve', 'open']);
    expect(w.shown[1]!.options.requireInteraction).toBe(true);
  });

  it('Approve says yes with the phone session, then says what happened', async () => {
    const w = worker(async () => new Response(JSON.stringify({ say: 'Approved. The run continues.' }), { status: 200 }));
    await w.push({ body: 'x', tag: 'n3', open: '/m#offer=a', offer: { id: '6f1c2d3e-0000-4000-8000-000000000002', summary: 'Approve?' } });
    await w.click(w.shown[0]!.options, 'approve');
    expect(w.fetched[0]!.url).toBe('/api/m/confirm');
    expect(w.fetched[0]!.init).toMatchObject({ method: 'POST', credentials: 'same-origin', headers: { 'x-dittoly-request': '1' } });
    expect(JSON.parse(String(w.fetched[0]!.init.body))).toEqual({ id: '6f1c2d3e-0000-4000-8000-000000000002', yes: true });
    expect(w.shown.at(-1)!.options.body).toBe('Approved. The run continues.');
    expect(w.opened).toEqual([]);
  });

  it('when Approve cannot be said here (signed out, expired), the phone page opens with the Yes', async () => {
    const w = worker(async () => new Response('{"error":"unauthenticated"}', { status: 401 }));
    await w.push({ body: 'x', tag: 'n4', open: '/m#offer=b&s=Approve%3F', offer: { id: '6f1c2d3e-0000-4000-8000-000000000003', summary: 'Approve?' } });
    await w.click(w.shown[0]!.options, 'approve');
    expect(w.opened).toEqual(['/m#offer=b&s=Approve%3F']);
  });

  it('a tap focuses an open phone page, else opens one; it never opens an address from outside', async () => {
    const open = worker(async () => new Response('{}'), [{ url: 'https://d.example.com/m' }]);
    await open.push({ body: 'x', tag: 'n5', open: '/m' });
    await open.click(open.shown[0]!.options);
    expect(open.focused).toEqual(['/m']);

    const closed = worker(async () => new Response('{}'));
    await closed.push({ body: 'x', tag: 'n6', open: 'https://evil.example/' });
    await closed.click(closed.shown[0]!.options);
    expect(closed.opened).toEqual(['/m']);
  });

  it('a push it cannot read still shows a plain notification', async () => {
    const w = worker(async () => new Response('{}'));
    await w.push('not json');
    expect(w.shown[0]).toMatchObject({ title: 'Dittoly', options: { body: 'There is something new for you in Dittoly.' } });
  });
});
