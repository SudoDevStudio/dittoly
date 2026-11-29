import { generateRequestDetails, generateVAPIDKeys } from 'web-push';
import { z } from 'zod';
import { audit } from '../core/audit.js';
import type { Cipher } from '../core/crypto.js';
import { badRequest } from '../core/errors.js';
import { errorType, log } from '../core/log.js';
import type { Db } from '../db/db.js';
import type { FetchLike } from '../sandbox/broker.js';
import type { ChatNotification } from '../channels/chat.js';
import type { DeviceCommands } from './commands.js';

/**
 * Web Push to connected phones (the /m page installed as an app). Each phone registers the
 * address its browser's push service gave it; a notification is encrypted to the phone's keys
 * (RFC 8291) and signed with the organization's VAPID key (RFC 8292), so the push service can
 * neither read nor forge it. A sign-off or a teammate's request carries the id of a Yes the phone
 * may say (the same offer the chats get); the phone's own session says it, at /api/m/confirm.
 *
 * Messages go only to the push services browsers use, never to an address of the phone's choosing.
 */

const KEY = 'web_push_vapid';
const aad = 'web-push:vapid-private-key';
/** How long a push service keeps a message for a phone that is off. */
const TTL_SECONDS = 12 * 3600;
const OFFER_SECONDS = 12 * 3600;

/** The push services of Chrome / Android / Edge (FCM), Firefox, Safari and Windows. */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^(web\.)?push\.apple\.com$/, /^[a-z0-9-]+\.push\.apple\.com$/, /^[a-z0-9-]+\.notify\.windows\.com$/];

export function isPushEndpoint(endpoint: string): boolean {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  return u.protocol === 'https:' && !u.port && !u.username && !u.password && PUSH_HOSTS.some((h) => h.test(u.hostname));
}

const b64url = z.string().regex(/^[A-Za-z0-9_-]+={0,2}$/);
export const subscriptionBody = z
  .object({
    endpoint: z.string().max(2048).refine(isPushEndpoint, 'not a push service this server sends to'),
    expirationTime: z.number().nullable().optional(),
    keys: z.object({ p256dh: b64url.min(80).max(120), auth: b64url.min(16).max(40) }).strict(),
  })
  .strict();

/** What the phone shows. Never run data: the same sentence as the other channels. */
export interface PushPayload {
  title: string;
  body: string;
  /** Collapses repeats of the same notification. */
  tag: string;
  /** The phone page to open; a Yes on offer is in its hash. */
  open: string;
  offer?: { id: string; summary: string };
}

export class WebPush {
  private keys: { publicKey: string; privateKey: string } | null = null;

  constructor(
    private readonly db: Db,
    private readonly cipher: Cipher,
    private readonly fetchImpl: FetchLike,
    private readonly publicUrl: string,
    private readonly commands: () => DeviceCommands,
  ) {}

  /** The organization's VAPID key pair: made once, the private key stored encrypted, shared by every server. */
  async vapid(): Promise<{ publicKey: string; privateKey: string }> {
    if (this.keys) return this.keys;
    const made = generateVAPIDKeys();
    await this.db.query(`INSERT INTO org_settings (key, value, updated_at) VALUES ($1, $2, now()) ON CONFLICT (key) DO NOTHING`, [
      KEY,
      JSON.stringify({ publicKey: made.publicKey, privateKeyEnc: this.cipher.encrypt(made.privateKey, aad) }),
    ]);
    // Another server may have made it first: use whichever is stored.
    const v = (await this.db.query<{ value: { publicKey: string; privateKeyEnc: string } }>(`SELECT value FROM org_settings WHERE key = $1`, [KEY])).rows[0]!.value;
    this.keys = { publicKey: v.publicKey, privateKey: this.cipher.decrypt(v.privateKeyEnc, aad) };
    return this.keys;
  }

  /** Who the push services can contact about this server's messages. */
  private get subject(): string {
    return this.publicUrl.startsWith('https://') ? new URL(this.publicUrl).origin : 'mailto:push@dittoly.invalid';
  }

  async status(deviceId: string): Promise<{ publicKey: string; subscribed: boolean }> {
    const { publicKey } = await this.vapid();
    const n = (await this.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM push_subscriptions WHERE device_id = $1`, [deviceId])).rows[0]!.n;
    return { publicKey, subscribed: n > 0 };
  }

  /** A phone turns push on. A browser gives one address; giving it again (or from another device) moves it. */
  async subscribe(deviceId: string, memberId: string, body: unknown): Promise<void> {
    const parsed = subscriptionBody.safeParse(body);
    if (!parsed.success) throw badRequest('invalid_push_subscription', parsed.error.issues.map((i) => i.message).join('; '));
    const s = parsed.data;
    await this.db.query(
      `INSERT INTO push_subscriptions (device_id, endpoint, p256dh, auth) VALUES ($1, $2, $3, $4)
       ON CONFLICT (endpoint) DO UPDATE SET device_id = EXCLUDED.device_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`,
      [deviceId, s.endpoint, s.keys.p256dh, s.keys.auth],
    );
    await audit(this.db, { actorId: memberId, action: 'device.push_on', subjectType: 'device', subjectId: deviceId, outcome: 'ok' });
  }

  async unsubscribe(deviceId: string, memberId: string): Promise<void> {
    await this.db.query(`DELETE FROM push_subscriptions WHERE device_id = $1`, [deviceId]);
    await audit(this.db, { actorId: memberId, action: 'device.push_off', subjectType: 'device', subjectId: deviceId, outcome: 'ok' });
  }

  /**
   * A notification to every phone the member connected that has push on. A sign-off or a teammate's
   * request offers a Yes on that phone. Throws when a phone should be tried again; phones already
   * sent to are skipped (chat_notification_deliveries is per device).
   */
  async notify(n: ChatNotification): Promise<void> {
    const { rows } = await this.db.query<{ id: string; device_id: string; endpoint: string; p256dh: string; auth: string }>(
      `SELECT s.id, s.device_id, s.endpoint, s.p256dh, s.auth
       FROM push_subscriptions s JOIN devices d ON d.id = s.device_id
       WHERE d.member_id = $1 AND d.channel = 'phone' AND d.revoked_at IS NULL AND d.expires_at > now()
         AND NOT EXISTS (SELECT 1 FROM chat_notification_deliveries x WHERE x.notification_id = $2 AND x.device_id = d.id)`,
      [n.memberId, n.id],
    );
    let failed: unknown = null;
    const sent = new Set<string>();
    for (const s of rows) {
      try {
        const offer = await this.offerFor(n, s.device_id);
        const payload: PushPayload = {
          title: 'Dittoly',
          body: offer ? `${n.text} ${offer.summary}` : n.text,
          tag: `n${n.id}`,
          open: offer ? `/m#offer=${offer.id}&s=${encodeURIComponent(offer.summary)}` : '/m',
          ...(offer ? { offer } : {}),
        };
        const gone = await this.send(s, payload, offer ? 'high' : 'normal');
        if (gone) continue;
        if (!sent.has(s.device_id)) {
          sent.add(s.device_id);
          await this.db.query(`INSERT INTO chat_notification_deliveries (notification_id, device_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [n.id, s.device_id]);
        }
      } catch (err) {
        log.warn('notification_failed', { channel: 'push', errorType: errorType(err) });
        failed = err;
      }
    }
    if (failed) throw failed;
  }

  /** Sends one message. Returns true when the push service says the phone unsubscribed (the address is removed). */
  async send(s: { id: string; endpoint: string; p256dh: string; auth: string }, payload: PushPayload, urgency: 'normal' | 'high' = 'normal'): Promise<boolean> {
    // Checked again here: an address stored before the list changed is not sent to.
    if (!isPushEndpoint(s.endpoint)) {
      await this.db.query(`DELETE FROM push_subscriptions WHERE id = $1`, [s.id]);
      return true;
    }
    const keys = await this.vapid();
    const req = generateRequestDetails({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload), {
      vapidDetails: { subject: this.subject, ...keys },
      TTL: TTL_SECONDS,
      urgency,
      topic: payload.tag.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32),
      contentEncoding: 'aes128gcm',
    });
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (k.toLowerCase() !== 'content-length') headers[k] = String(v);
    const res = await this.fetchImpl(req.endpoint, { method: 'POST', headers, body: req.body ? new Uint8Array(req.body) : null, signal: AbortSignal.timeout(15_000) });
    if (res.status === 404 || res.status === 410) {
      await this.db.query(`DELETE FROM push_subscriptions WHERE id = $1`, [s.id]);
      log.info('push_subscription_gone', {});
      return true;
    }
    if (!res.ok) throw new Error(`push_http_${res.status}`);
    await this.db.query(`UPDATE push_subscriptions SET last_ok_at = now() WHERE id = $1`, [s.id]);
    return false;
  }

  private async offerFor(n: ChatNotification, deviceId: string): Promise<{ id: string; summary: string } | null> {
    if (n.kind === 'approval_needed' && n.runId && n.stepId) {
      const name = (await this.db.query<{ name: string }>(
        `SELECT f.name FROM runs r JOIN flow_versions v ON v.id = r.flow_version_id JOIN flows f ON f.id = v.flow_id WHERE r.id = $1`,
        [n.runId],
      )).rows[0]?.name;
      return this.commands().offer(deviceId, { kind: 'gate', runId: n.runId, stepId: n.stepId, decision: 'approved' }, `Approve "${n.stepId} in ${name ?? 'a run'}"?`, OFFER_SECONDS);
    }
    if (n.kind === 'delegation_requested' && n.delegationId) {
      return this.commands().offer(deviceId, { kind: 'delegation', delegationId: n.delegationId, decision: 'approved' }, 'Run it with your account?', OFFER_SECONDS);
    }
    return null;
  }
}
