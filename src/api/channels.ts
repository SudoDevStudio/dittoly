import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { App } from '../app.js';
import { ChatUnreachable } from '../channels/chat.js';
import { conflict, forbidden } from '../core/errors.js';
import { me, parse } from './http.js';

/** Linking Telegram and WhatsApp chats from the portal, and the admin's settings for both. */
export function registerChannelRoutes(api: FastifyInstance, app: App): void {
  api.get('/chat-channels', async () => ({ telegram: app.telegram !== null, whatsapp: app.whatsapp !== null }));
  api.post('/me/chat-links', async (req) => {
    const { channel } = parse(z.object({ channel: z.enum(['telegram', 'whatsapp']) }).strict(), req.body);
    const { code, expiresAt } = await app.chat.startLink(me(req), channel);
    if (channel === 'telegram') {
      const bot = await app.telegram!.botUsername();
      return { channel, expiresAt, url: `https://t.me/${bot}?start=${code}`, bot, code };
    }
    return { channel, expiresAt, url: app.whatsapp!.chatLink(`link ${code}`), code };
  });

  // ---- Admin: the organization's bot and number (keys are stored encrypted and never returned)
  const admin = (req: Parameters<typeof me>[0]) => {
    const m = me(req);
    if (m.role !== 'admin') throw forbidden('admin_only');
    return m;
  };
  api.get('/admin/chat-channels', async (req) => {
    admin(req);
    return app.chatSettings.view(app.config.publicUrl);
  });
  api.put('/admin/chat-channels/telegram', async (req) => app.chatSettings.setTelegram(admin(req), req.body));
  api.put('/admin/chat-channels/whatsapp', async (req, reply) => {
    await app.chatSettings.setWhatsApp(admin(req), req.body);
    return reply.status(204).send();
  });
  api.delete<{ Params: { channel: string } }>('/admin/chat-channels/:channel', async (req, reply) => {
    const channel = parse(z.enum(['telegram', 'whatsapp']), req.params.channel);
    await app.chatSettings.remove(admin(req), channel);
    return reply.status(204).send();
  });

  /** A test message to the caller's own linked chats on a channel: proves the key and the link work. */
  api.post('/me/chat-test', async (req) => {
    const { channel } = parse(z.object({ channel: z.enum(['telegram', 'whatsapp']) }).strict(), req.body);
    const sender = app.chat.senders.get(channel);
    if (!sender) throw conflict('channel_not_configured');
    const { rows } = await app.db.query<{ external_id: string; last_seen_at: Date | null }>(
      `SELECT external_id, last_seen_at FROM devices WHERE member_id = $1 AND channel = $2 AND revoked_at IS NULL AND expires_at > now()`,
      [me(req).id, channel],
    );
    if (!rows.length) throw conflict('chat_not_linked');
    const results: string[] = [];
    for (const r of rows) {
      try {
        await sender.notify(r.external_id, 'Test from Dittoly: notifications reach this chat.', { lastInboundAt: r.last_seen_at });
        results.push('sent');
      } catch (err) {
        results.push(err instanceof ChatUnreachable ? err.message : (err as Error).message.slice(0, 80));
      }
    }
    return { results };
  });
}
