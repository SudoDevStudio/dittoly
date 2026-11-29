import { createECDH, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { isPushEndpoint, WebPush } from '../src/devices/push.js';
import { newShortCode, normalizeShortCode } from '../src/devices/service.js';
import type { FetchLike } from '../src/sandbox/broker.js';
import { approvedReleaseFlow, approveExampleModules, giveAllCredentials, makeWorld, releaseInputs, type World } from './helpers.js';

/**
 * Web Push to a connected phone: encrypted to the phone's keys and signed with the organization's
 * VAPID key, sent only to real push services; a sign-off carries a Yes the phone's session says.
 */
const ece = createRequire(import.meta.url)('http_ece') as { decrypt: (buf: Buffer, p: Record<string, unknown>) => Buffer };

let w: World;
let api: ReturnType<typeof buildServer>;
/** What reached the push service, and what it answers next. */
const pushed: { url: string; headers: Headers; body: Buffer }[] = [];
let answer = 201;

beforeAll(async () => {
  const fakes: FetchLike = async (url, init) => {
    if (isPushEndpoint(url)) {
      pushed.push({ url, headers: new Headers(init.headers), body: Buffer.from(init.body as Uint8Array) });
      return new Response(null, { status: answer });
    }
    return w.fake.fetch(url, init);
  };
  w = await makeWorld({}, { fetchImpl: fakes });
  await approveExampleModules(w);
  await giveAllCredentials(w, w.alice);
  api = buildServer(w.app);
});
afterAll(async () => {
  await api.close();
  await w.db.end();
});

/** A browser's push subscription: its keys, so the test can read what was sent. */
function browser(endpoint: string) {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    ecdh,
    auth,
    subscription: { endpoint, expirationTime: null, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } },
    read: (body: Buffer) => JSON.parse(ece.decrypt(body, { version: 'aes128gcm', privateKey: ecdh, authSecret: auth }).toString('utf8')),
  };
}

/** Connect a phone for a member by the typed code; returns its cookie. */
async function phone(token: string, typed?: (code: string) => string): Promise<string> {
  const p = (await api.inject({ method: 'POST', url: '/api/devices/pair', headers: { authorization: `Bearer ${token}` }, payload: { origin: 'https://dittoly.example.com' } })).json();
  const code = typed ? typed(p.shortCode) : p.shortCode;
  const res = await api.inject({ method: 'POST', url: '/auth/device/pair', headers: { 'x-dittoly-request': '1' }, payload: { code, name: 'Pixel' } });
  expect(res.statusCode).toBe(200);
  const c = res.cookies.find((x) => x.name === 'dty_device')!;
  return `dty_device=${c.value}`;
}
const asPhone = (cookie: string) => ({ cookie, 'x-dittoly-request': '1' });

describe('connecting a phone by typing a code', () => {
  it('the code is 12 easy characters and forgives case, dashes and look-alikes', () => {
    const c = newShortCode();
    expect(c).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(normalizeShortCode(' ab1o-iL2 x')).toBe('AB10112X');
  });

  it('works once, typed any way, and either code then stops working', async () => {
    const p = (await api.inject({ method: 'POST', url: '/api/devices/pair', headers: { authorization: `Bearer ${w.tokens.bob}` }, payload: { origin: 'https://dittoly.example.com' } })).json();
    expect(p.shortCode).toMatch(/^.{4}-.{4}-.{4}$/);
    const typed = p.shortCode.toLowerCase().replace(/-/g, ' ');
    const ok = await api.inject({ method: 'POST', url: '/auth/device/pair', headers: { 'x-dittoly-request': '1' }, payload: { code: typed, name: 'iPhone' } });
    expect(ok.statusCode).toBe(200);
    const again = await api.inject({ method: 'POST', url: '/auth/device/pair', headers: { 'x-dittoly-request': '1' }, payload: { code: p.shortCode, name: 'iPhone' } });
    expect(again.statusCode).toBe(401);
    const qr = await api.inject({ method: 'POST', url: '/auth/device/pair', headers: { 'x-dittoly-request': '1' }, payload: { code: new URL(p.url).hash.slice(1), name: 'iPhone' } });
    expect(qr.statusCode).toBe(401);
  });

  it('stops answering after ten tries a minute from one address', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) {
      codes.push((await api.inject({ method: 'POST', url: '/auth/device/pair', remoteAddress: '203.0.113.9', headers: { 'x-dittoly-request': '1' }, payload: { code: 'ZZZZ-ZZZZ-ZZZZ' } })).statusCode);
    }
    expect(codes.slice(0, 10).every((c) => c === 401)).toBe(true);
    expect(codes.slice(10)).toEqual([429, 429]);
  });
});

describe('turning push on', () => {
  it('gives the organization key, the same on every server, and only to a phone', async () => {
    const cookie = await phone(w.tokens.approver);
    const s = (await api.inject({ method: 'GET', url: '/api/m/push', headers: asPhone(cookie) })).json();
    expect(s.subscribed).toBe(false);
    expect(s.publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
    const other = new WebPush(w.db, w.app.cipher, async () => new Response(), 'https://x', () => w.app.deviceCommands);
    expect((await other.vapid()).publicKey).toBe(s.publicKey);
    // The private key is stored encrypted.
    const raw = JSON.stringify((await w.db.query(`SELECT value FROM org_settings WHERE key = 'web_push_vapid'`)).rows);
    expect(raw).not.toContain((await other.vapid()).privateKey);
    expect((await api.inject({ method: 'GET', url: '/api/m/push', headers: { authorization: `Bearer ${w.tokens.approver}` } })).statusCode).toBe(403);
  });

  it('accepts only the push services browsers use, never an address of the phone\'s choosing', async () => {
    const cookie = await phone(w.tokens.approver);
    for (const endpoint of ['http://127.0.0.1:8080/x', 'https://169.254.169.254/latest', 'https://evil.example/push', 'https://fcm.googleapis.com:8443/x', 'https://fcm.googleapis.com.evil.example/x']) {
      const r = await api.inject({ method: 'PUT', url: '/api/m/push', headers: asPhone(cookie), payload: browser(endpoint).subscription });
      expect(r.statusCode, endpoint).toBe(400);
    }
    for (const endpoint of ['https://fcm.googleapis.com/fcm/send/abc', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://web.push.apple.com/QK', 'https://wns2-db5p.notify.windows.com/w/?token=x']) {
      expect(isPushEndpoint(endpoint), endpoint).toBe(true);
    }
  });
});

describe('a notification reaches the phone', () => {
  it('encrypted and signed; a sign-off comes with a Yes that the phone says', async () => {
    const cookie = await phone(w.tokens.approver);
    const b = browser('https://fcm.googleapis.com/fcm/send/approver-phone');
    expect((await api.inject({ method: 'PUT', url: '/api/m/push', headers: asPhone(cookie), payload: b.subscription })).statusCode).toBe(204);
    expect((await api.inject({ method: 'GET', url: '/api/m/push', headers: asPhone(cookie) })).json().subscribed).toBe(true);

    pushed.length = 0;
    for (const mr of w.fake.mrs) mr.state = 'opened';
    const v = await approvedReleaseFlow(w);
    const runId = await w.app.engine.startRun(v.id, w.alice.id, releaseInputs);
    await w.app.worker.drain();
    const mine = pushed.filter((p) => p.url.endsWith('/approver-phone'));
    expect(mine.length).toBeGreaterThanOrEqual(1);
    const req = mine.at(-1)!;
    expect(req.headers.get('content-encoding')).toBe('aes128gcm');
    expect(req.headers.get('authorization')).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]{87}$/);
    expect(req.headers.get('urgency')).toBe('high');
    expect(Number(req.headers.get('ttl'))).toBe(43200);
    // Only the phone can read it; it says what waits, never the run's data.
    expect(req.body.toString('utf8')).not.toContain('Approve');
    const msg = b.read(req.body);
    expect(msg.body).toMatch(/A step is waiting for your approval\. Approve "signoff in Release coordination"\?/);
    expect(msg.open).toMatch(/^\/m#offer=[0-9a-f-]{36}&s=/);
    expect(JSON.stringify(msg)).not.toContain('acme/app');

    // The notification's Approve: the phone's own session says yes to that offer.
    const yes = await api.inject({ method: 'POST', url: '/api/m/confirm', headers: asPhone(cookie), payload: { id: msg.offer.id, yes: true } });
    expect(yes.json().say).toBe('Approved. The run continues.');
    await w.app.worker.drain();
    expect((await w.db.query(`SELECT status FROM runs WHERE id = $1`, [runId])).rows[0].status).not.toBe('waiting');
    // Another phone cannot say yes to it.
    const bobPhone = await phone(w.tokens.bob);
    expect((await api.inject({ method: 'POST', url: '/api/m/confirm', headers: asPhone(bobPhone), payload: { id: msg.offer.id, yes: true } })).json().say).toBe('That has expired. Please say it again.');
  });

  it('a retried delivery does not push twice; a phone that unsubscribed is forgotten; members can turn push off', async () => {
    const send = async () => {
      const { rows } = await w.db.query<{ id: string }>(`INSERT INTO notifications (member_id, kind) VALUES ($1, 'watch_failed') RETURNING id`, [w.approver.id]);
      await w.app.delivery.deliver(String(rows[0]!.id));
      await w.app.delivery.deliver(String(rows[0]!.id));
    };
    pushed.length = 0;
    await send();
    expect(pushed.filter((p) => p.url.endsWith('/approver-phone'))).toHaveLength(1);

    await api.inject({ method: 'PUT', url: '/api/me/settings', headers: { authorization: `Bearer ${w.tokens.approver}` }, payload: { pushNotifications: false } });
    expect((await api.inject({ method: 'GET', url: '/api/me/settings', headers: { authorization: `Bearer ${w.tokens.approver}` } })).json()).toMatchObject({ pushNotifications: false, pushPhones: 1 });
    pushed.length = 0;
    await send();
    expect(pushed).toHaveLength(0);
    await api.inject({ method: 'PUT', url: '/api/me/settings', headers: { authorization: `Bearer ${w.tokens.approver}` }, payload: { pushNotifications: true } });

    answer = 410;
    await send();
    answer = 201;
    expect((await w.db.query(`SELECT count(*)::int AS n FROM push_subscriptions WHERE endpoint LIKE '%/approver-phone'`)).rows[0].n).toBe(0);
  });

  it('a push service that is down is retried with the job', async () => {
    const cookie = await phone(w.tokens.admin);
    await api.inject({ method: 'PUT', url: '/api/m/push', headers: asPhone(cookie), payload: browser('https://updates.push.services.mozilla.com/wpush/v2/admin').subscription });
    const { rows } = await w.db.query<{ id: string }>(`INSERT INTO notifications (member_id, kind) VALUES ($1, 'module_review_needed') RETURNING id`, [w.admin.id]);
    answer = 503;
    await expect(w.app.delivery.deliver(String(rows[0]!.id))).rejects.toThrow('push_http_503');
    answer = 201;
    await expect(w.app.delivery.deliver(String(rows[0]!.id))).resolves.toBeUndefined();
    expect((await api.inject({ method: 'DELETE', url: '/api/m/push', headers: asPhone(cookie) })).statusCode).toBe(204);
    expect((await api.inject({ method: 'GET', url: '/api/m/push', headers: asPhone(cookie) })).json().subscribed).toBe(false);
  });
});
