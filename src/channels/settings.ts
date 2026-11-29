import { createHash } from 'node:crypto';
import { z } from 'zod';
import { audit } from '../core/audit.js';
import type { Cipher } from '../core/crypto.js';
import { badRequest, forbidden } from '../core/errors.js';
import { errorType, log } from '../core/log.js';
import type { Member } from '../core/members.js';
import type { Db } from '../db/db.js';
import type { FetchLike } from '../sandbox/broker.js';
import type { ChatChannel, ChatChannels } from './chat.js';
import { TelegramBot } from './telegram.js';
import { WHATSAPP_API_VERSION, WhatsApp, type WhatsAppConfig } from './whatsapp.js';

/**
 * The organization's Telegram bot and WhatsApp number, set by an admin on the Admin page.
 * The keys are stored encrypted in org_settings and are never shown again. An admin's
 * setting takes precedence over DITTOLY_TELEGRAM_* / DITTOLY_WHATSAPP_* until it is removed.
 * Changes apply without a restart: here at once, on the organization's other servers at
 * their next maintenance pass.
 */

const KEY = 'chat_channels';
const aad = (field: string) => `chat-settings:${field}`;

interface Stored {
  telegram?: { botTokenEnc: string };
  whatsapp?: {
    tokenEnc: string;
    appSecretEnc: string;
    verifyTokenEnc: string;
    phoneNumberId: string;
    number: string;
    apiVersion: string;
    template?: { name: string; language: string } | null;
  };
}

export const telegramBody = z.object({ botToken: z.string().trim().regex(/^\d{3,20}:[\w-]{20,100}$/, 'a bot token from @BotFather, like 123456:ABC…') }).strict();

export const whatsappBody = z
  .object({
    phoneNumberId: z.string().trim().regex(/^\d{5,20}$/, 'the numeric phone number ID'),
    number: z.string().trim().regex(/^\d{6,15}$/, 'the business number in digits with country code, e.g. 919812345678'),
    /** Left out to keep the stored one. */
    token: z.string().trim().min(20).max(1000).optional(),
    appSecret: z.string().trim().min(16).max(200).optional(),
    verifyToken: z.string().trim().min(16).max(200).optional(),
    apiVersion: z.string().trim().regex(/^v\d+\.\d+$/, 'like v27.0').optional(),
    /** An approved utility template with one body parameter, for notifications after 24 hours; null: none. */
    template: z
      .object({
        name: z.string().trim().regex(/^[a-z0-9_]{1,512}$/, 'the template name: lower case, digits and _'),
        language: z.string().trim().regex(/^[a-z]{2,3}(_[A-Z]{2})?$/, 'a language code, e.g. en or en_US'),
      })
      .strict()
      .nullable()
      .optional(),
  })
  .strict();

export interface EnvChat {
  telegram: { botToken: string } | null;
  whatsapp: WhatsAppConfig | null;
}

type Source = 'admin' | 'environment' | null;

export class ChatSettings {
  telegram: TelegramBot | null = null;
  whatsapp: WhatsApp | null = null;
  private source: { telegram: Source; whatsapp: Source } = { telegram: null, whatsapp: null };
  private stamp = { telegram: '', whatsapp: '' };
  private polling = false;
  private updated: { by: string | null; at: Date } | null = null;
  private waView: Omit<WhatsAppConfig, 'token' | 'appSecret' | 'verifyToken'> | null = null;

  constructor(
    private readonly db: Db,
    private readonly cipher: Cipher,
    private readonly fetchImpl: FetchLike,
    private readonly chat: ChatChannels,
    private readonly env: EnvChat,
  ) {
    // Until the stored settings are read, the server's configuration applies.
    this.apply({ telegram: env.telegram, whatsapp: env.whatsapp }, { telegram: env.telegram ? 'environment' : null, whatsapp: env.whatsapp ? 'environment' : null });
  }

  private async read(): Promise<{ stored: Stored; by: string | null; at: Date } | null> {
    const row = (await this.db.query<{ value: Stored; handle: string | null; updated_at: Date }>(
      `SELECT s.value, m.handle, s.updated_at FROM org_settings s LEFT JOIN members m ON m.id = s.updated_by WHERE s.key = $1`,
      [KEY],
    )).rows[0];
    return row ? { stored: row.value, by: row.handle, at: row.updated_at } : null;
  }

  /** Apply what is stored (at startup and on each maintenance pass). */
  async refresh(): Promise<void> {
    const row = await this.read();
    this.updated = row ? { by: row.by, at: row.at } : null;
    const s = row?.stored ?? {};
    let telegram = this.env.telegram;
    let whatsapp = this.env.whatsapp;
    const source: { telegram: Source; whatsapp: Source } = { telegram: telegram ? 'environment' : null, whatsapp: whatsapp ? 'environment' : null };
    try {
      if (s.telegram) {
        telegram = { botToken: this.cipher.decrypt(s.telegram.botTokenEnc, aad('telegram:botToken')) };
        source.telegram = 'admin';
      }
      if (s.whatsapp) {
        const w = s.whatsapp;
        whatsapp = {
          token: this.cipher.decrypt(w.tokenEnc, aad('whatsapp:token')),
          appSecret: this.cipher.decrypt(w.appSecretEnc, aad('whatsapp:appSecret')),
          verifyToken: this.cipher.decrypt(w.verifyTokenEnc, aad('whatsapp:verifyToken')),
          phoneNumberId: w.phoneNumberId,
          number: w.number,
          apiVersion: w.apiVersion,
          template: w.template ?? null,
        };
        source.whatsapp = 'admin';
      }
    } catch (err) {
      log.error('chat_settings_unreadable', { errorType: errorType(err) });
    }
    this.apply({ telegram, whatsapp }, source);
  }

  /** Replace a channel only when its settings changed; a running Telegram poller moves to the new bot. */
  private apply(cfg: EnvChat, source: { telegram: Source; whatsapp: Source }): void {
    this.source = source;
    const tgStamp = cfg.telegram ? hash(cfg.telegram.botToken) : '';
    if (tgStamp !== this.stamp.telegram) {
      this.stamp.telegram = tgStamp;
      const old = this.telegram;
      if (old) void old.stop();
      this.telegram = cfg.telegram ? new TelegramBot(cfg.telegram.botToken, this.fetchImpl, this.db, this.chat) : null;
      this.set('telegram', this.telegram);
      if (this.polling) this.telegram?.start();
    }
    const waStamp = cfg.whatsapp ? hash(JSON.stringify(cfg.whatsapp)) : '';
    if (waStamp !== this.stamp.whatsapp) {
      this.stamp.whatsapp = waStamp;
      this.whatsapp = cfg.whatsapp ? new WhatsApp(cfg.whatsapp, this.fetchImpl, this.chat) : null;
      this.set('whatsapp', this.whatsapp);
    }
    this.waView = cfg.whatsapp
      ? { phoneNumberId: cfg.whatsapp.phoneNumberId, number: cfg.whatsapp.number, apiVersion: cfg.whatsapp.apiVersion, template: cfg.whatsapp.template ?? null }
      : null;
  }

  private set(channel: ChatChannel, sender: TelegramBot | WhatsApp | null): void {
    if (sender) this.chat.senders.set(channel, sender);
    else this.chat.senders.delete(channel);
  }

  /** This server reads Telegram (one server per bot). */
  startPolling(): void {
    this.polling = true;
    this.telegram?.start();
  }

  async stopPolling(): Promise<void> {
    this.polling = false;
    await this.telegram?.stop();
  }

  /** For the Admin page: what is set up and where it comes from; never a key. */
  async view(publicUrl: string) {
    let bot: string | null = null;
    if (this.telegram) bot = await this.telegram.botUsername().catch(() => null);
    return {
      telegram: { source: this.source.telegram, bot },
      whatsapp: {
        source: this.source.whatsapp,
        ...(this.waView ?? {}),
        webhookUrl: `${publicUrl.replace(/\/$/, '')}/channels/whatsapp`,
        defaultApiVersion: WHATSAPP_API_VERSION,
      },
      updated: this.updated,
    };
  }

  private async write(actor: Member, next: Stored, action: string): Promise<void> {
    if (next.telegram || next.whatsapp) {
      await this.db.query(
        `INSERT INTO org_settings (key, value, updated_by, updated_at) VALUES ($1, $2, $3, now())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [KEY, JSON.stringify(next), actor.id],
      );
    } else {
      await this.db.query(`DELETE FROM org_settings WHERE key = $1`, [KEY]);
    }
    await audit(this.db, { actorId: actor.id, action, subjectType: 'org', subjectId: KEY, outcome: 'ok' });
    await this.refresh();
  }

  /** An admin sets the Telegram bot. The token is checked with Telegram first. */
  async setTelegram(actor: Member, body: unknown): Promise<{ bot: string }> {
    if (actor.role !== 'admin') throw forbidden('admin_only');
    const parsed = telegramBody.safeParse(body);
    if (!parsed.success) throw badRequest('invalid_telegram_settings', parsed.error.issues.map((i) => i.message).join('; '));
    let bot: string;
    try {
      bot = await new TelegramBot(parsed.data.botToken, this.fetchImpl, this.db, this.chat).botUsername();
    } catch {
      throw badRequest('telegram_token_rejected', 'Telegram did not accept this token. Copy it again from @BotFather.');
    }
    const stored = (await this.read())?.stored ?? {};
    await this.write(actor, { ...stored, telegram: { botTokenEnc: this.cipher.encrypt(parsed.data.botToken, aad('telegram:botToken')) } }, 'chat.telegram_set');
    return { bot };
  }

  /** An admin sets the WhatsApp number. Keys left out keep their stored values. */
  async setWhatsApp(actor: Member, body: unknown): Promise<void> {
    if (actor.role !== 'admin') throw forbidden('admin_only');
    const parsed = whatsappBody.safeParse(body);
    if (!parsed.success) throw badRequest('invalid_whatsapp_settings', parsed.error.issues.map((i) => i.message).join('; '));
    const b = parsed.data;
    const stored = (await this.read())?.stored ?? {};
    const old = stored.whatsapp;
    const secret = (value: string | undefined, field: 'token' | 'appSecret' | 'verifyToken', oldEnc: string | undefined) => {
      if (value !== undefined) return this.cipher.encrypt(value, aad(`whatsapp:${field}`));
      if (oldEnc) return oldEnc;
      throw badRequest('invalid_whatsapp_settings', `${field} is required`);
    };
    const whatsapp: NonNullable<Stored['whatsapp']> = {
      tokenEnc: secret(b.token, 'token', old?.tokenEnc),
      appSecretEnc: secret(b.appSecret, 'appSecret', old?.appSecretEnc),
      verifyTokenEnc: secret(b.verifyToken, 'verifyToken', old?.verifyTokenEnc),
      phoneNumberId: b.phoneNumberId,
      number: b.number,
      apiVersion: b.apiVersion ?? old?.apiVersion ?? WHATSAPP_API_VERSION,
      template: b.template === undefined ? (old?.template ?? null) : b.template,
    };
    await this.write(actor, { ...stored, whatsapp }, 'chat.whatsapp_set');
  }

  /** An admin removes a channel's setting; the server's configuration (if any) applies again. */
  async remove(actor: Member, channel: ChatChannel): Promise<void> {
    if (actor.role !== 'admin') throw forbidden('admin_only');
    const stored = (await this.read())?.stored ?? {};
    const { [channel]: _gone, ...rest } = stored;
    await this.write(actor, rest, `chat.${channel}_removed`);
  }
}

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
