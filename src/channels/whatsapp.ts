import { createHmac, timingSafeEqual } from 'node:crypto';
import { log } from '../core/log.js';
import type { FetchLike } from '../sandbox/broker.js';
import type { ChatChannels, ChatSender, NotifyOptions } from './chat.js';
import { ChatUnreachable } from './chat.js';

/**
 * WhatsApp Business Cloud API: messages arrive at a webhook Meta calls (signed with
 * the app secret in X-Hub-Signature-256), replies go out through the Graph API.
 * Questions that need a yes get two reply buttons.
 *
 * A person is known by their business-scoped user ID (from_user_id), which Meta always
 * sends; the phone number (from) is left out for people who use a WhatsApp username.
 * Messages go to `recipient` for a BSUID and to `to` for a phone number.
 *
 * Meta only accepts a free-form message within 24 hours of the person's last message
 * (the customer service window). A notification outside it goes as the approved
 * template the admin named, with the text as its one body parameter ({{1}}); without
 * a template it is not sent.
 */

export interface WhatsAppConfig {
  token: string;
  phoneNumberId: string;
  number: string;
  appSecret: string;
  verifyToken: string;
  apiVersion: string;
  /** An approved utility template with one body parameter, for notifications outside the 24-hour window. */
  template?: { name: string; language: string } | null;
}

/** The current Graph API version when this was written (Meta's docs, November 2026). */
export const WHATSAPP_API_VERSION = 'v27.0';

/** Meta's customer service window, with a margin for clocks and delivery. */
const WINDOW_MS = 24 * 3_600_000 - 10 * 60_000;
/** Error code: more than 24 hours have passed since the person last wrote. */
const OUTSIDE_WINDOW = 131047;

interface WebhookMessage {
  id?: string;
  from?: string;
  from_user_id?: string;
  type?: string;
  text?: { body?: string };
  interactive?: { type?: string; button_reply?: { id?: string } };
}
interface WebhookBody {
  entry?: { changes?: { value?: { messages?: WebhookMessage[] } }[] }[];
}

export class WhatsAppError extends Error {
  constructor(
    readonly status: number,
    readonly code: number | null,
  ) {
    super(`whatsapp_send_${status}${code ? `_${code}` : ''}`);
  }
}

/** A business-scoped user ID ("US.1349…", "US.ENT.1181…") rather than a phone number. */
const isBsuid = (id: string) => id.includes('.');

/** A template parameter is one line of text. */
export function templateParam(text: string): string {
  return text.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 700);
}

export class WhatsApp implements ChatSender {
  /** Meta may deliver a message more than once. */
  private readonly seen: string[] = [];

  constructor(
    private readonly cfg: WhatsAppConfig,
    private readonly fetchImpl: FetchLike,
    private readonly chat: ChatChannels,
  ) {}

  /** The link that opens a chat with the business number, with the text filled in. */
  chatLink(text: string): string {
    return `https://wa.me/${this.cfg.number}?text=${encodeURIComponent(text)}`;
  }

  private async post(body: Record<string, unknown>, to: string): Promise<void> {
    const res = await this.fetchImpl(`https://graph.facebook.com/${this.cfg.apiVersion}/${this.cfg.phoneNumberId}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.cfg.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', ...(isBsuid(to) ? { recipient: to } : { to }), ...body }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => null)) as { error?: { code?: number } } | null;
      throw new WhatsAppError(res.status, typeof err?.error?.code === 'number' ? err.error.code : null);
    }
  }

  async send(to: string, text: string, confirm?: { id: string }): Promise<void> {
    await this.post(
      confirm
        ? {
            type: 'interactive',
            interactive: {
              type: 'button',
              body: { text: text.slice(0, 1024) },
              action: {
                buttons: [
                  { type: 'reply', reply: { id: `y:${confirm.id}`, title: 'Yes' } },
                  { type: 'reply', reply: { id: `n:${confirm.id}`, title: 'No' } },
                ],
              },
            },
          }
        : { type: 'text', text: { body: text.slice(0, 4096) } },
      to,
    );
  }

  /** A notification: free-form inside the 24-hour window, else the admin's template. */
  async notify(to: string, text: string, opts: NotifyOptions): Promise<void> {
    const open = opts.lastInboundAt !== null && Date.now() - opts.lastInboundAt.getTime() < WINDOW_MS;
    if (open) {
      try {
        return await this.send(to, text, opts.confirm);
      } catch (err) {
        // Our clock and Meta's may disagree on when the window closed.
        if (!(err instanceof WhatsAppError && err.code === OUTSIDE_WINDOW)) throw err;
      }
    }
    const t = this.cfg.template;
    if (!t) throw new ChatUnreachable('whatsapp_outside_window_no_template');
    await this.post(
      {
        type: 'template',
        template: { name: t.name, language: { code: t.language }, components: [{ type: 'body', parameters: [{ type: 'text', text: templateParam(text) }] }] },
      },
      to,
    );
  }

  /** Meta's subscription check: echo the challenge when the verify token matches. */
  verify(query: Record<string, string | undefined>): string | null {
    const token = query['hub.verify_token'] ?? '';
    const ok = query['hub.mode'] === 'subscribe' && token.length === this.cfg.verifyToken.length && timingSafeEqual(Buffer.from(token), Buffer.from(this.cfg.verifyToken));
    return ok ? (query['hub.challenge'] ?? '') : null;
  }

  /** A webhook delivery. Returns false when the signature is wrong; `done` settles once replies are sent. */
  receive(raw: Buffer, signature: string | undefined): { ok: boolean; done: Promise<void> } {
    const expected = `sha256=${createHmac('sha256', this.cfg.appSecret).update(raw).digest('hex')}`;
    if (!signature || signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
      return { ok: false, done: Promise.resolve() };
    }
    let body: WebhookBody;
    try {
      body = JSON.parse(raw.toString('utf8')) as WebhookBody;
    } catch {
      return { ok: true, done: Promise.resolve() };
    }
    const work: Promise<void>[] = [];
    for (const entry of body.entry ?? []) {
      for (const change of entry.changes ?? []) {
        for (const m of change.value?.messages ?? []) {
          // The BSUID is always sent; the phone number is not when the person uses a username.
          const from = m.from_user_id ?? m.from;
          if (!from || !m.id || this.seen.includes(m.id)) continue;
          this.seen.push(m.id);
          if (this.seen.length > 500) this.seen.shift();
          if (m.type === 'text' && typeof m.text?.body === 'string') {
            work.push(this.chat.handle('whatsapp', { chatId: from, text: m.text.body, private: true }));
          } else if (m.type === 'interactive' && m.interactive?.button_reply?.id) {
            work.push(this.chat.handle('whatsapp', { chatId: from, text: null, button: m.interactive.button_reply.id, private: true }));
          } else {
            work.push(this.send(from, 'Please write your request as text.').catch(() => undefined));
          }
        }
      }
    }
    // Status updates (sent, delivered, read) carry no messages and need nothing.
    return {
      ok: true,
      done: Promise.all(work).then(
        () => undefined,
        () => log.warn('whatsapp_handle_failed', {}),
      ),
    };
  }
}
