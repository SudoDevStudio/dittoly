import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MockProvider } from '../src/ai/provider.js';
import { buildServer } from '../src/api/server.js';
import { ChatChannels } from '../src/channels/chat.js';
import { ChatSettings } from '../src/channels/settings.js';
import { templateParam } from '../src/channels/whatsapp.js';
import type { FetchLike } from '../src/sandbox/broker.js';
import { approvedReleaseFlow, approveExampleModules, giveAllCredentials, makeWorld, releaseInputs, type World } from './helpers.js';

/**
 * An admin sets the organization's Telegram bot and WhatsApp number on the Admin page (keys
 * stored encrypted, never shown again), and every notification reaches the chats people linked;
 * a sign-off comes with a Yes that approves it.
 */
const ai = new MockProvider();
let w: World;
let api: ReturnType<typeof buildServer>;
const auth = (t: string) => ({ authorization: `Bearer ${t}` });

const TG_TOKEN = '123456:chat-settings-token-abcdefgh';
const TG_OTHER = '654321:another-bot-token-abcdefgh';
const WA = { phoneNumberId: '1234567890', number: '919800000000', token: 'whatsapp-access-token-for-settings', appSecret: 'whatsapp-app-secret-for-settings', verifyToken: 'verify-token-for-settings-123' };

const telegramSent: { bot: string; method: string; body: Record<string, unknown> }[] = [];
let updates: unknown[] = [];
const whatsappSent: { path: string; body: Record<string, unknown> }[] = [];
/** The Graph API's answer to the next free-form WhatsApp message, when set. */
let whatsappReject: { status: number; code: number } | null = null;

beforeAll(async () => {
  const fakes: FetchLike = async (url, init) => {
    const u = new URL(url);
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
    if (u.host === 'api.telegram.org') {
      const [, botPart, method] = u.pathname.split('/');
      const token = botPart!.slice(3);
      if (token !== TG_TOKEN && token !== TG_OTHER) return json({ ok: false, error_code: 401 }, 401);
      const body = JSON.parse(String(init.body ?? '{}'));
      if (method === 'getMe') return json({ ok: true, result: { id: Number(token.split(':')[0]), is_bot: true, username: token === TG_TOKEN ? 'org_bot' : 'other_bot' } });
      if (method === 'getUpdates') {
        const out = updates.filter((x) => (x as { update_id: number }).update_id >= (body.offset ?? 0));
        updates = [];
        return json({ ok: true, result: out });
      }
      telegramSent.push({ bot: token, method: method!, body });
      return json({ ok: true, result: true });
    }
    if (u.host === 'graph.facebook.com') {
      expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${WA.token}`);
      const body = JSON.parse(String(init.body));
      if (whatsappReject && body.type !== 'template') {
        const r = whatsappReject;
        whatsappReject = null;
        return json({ error: { code: r.code, message: 'rejected' } }, r.status);
      }
      whatsappSent.push({ path: u.pathname, body });
      return json({ messages: [{ id: 'wamid.x' }] });
    }
    return w.fake.fetch(url, init);
  };
  w = await makeWorld({}, { ai, fetchImpl: fakes });
  await approveExampleModules(w);
  await giveAllCredentials(w, w.alice);
  api = buildServer(w.app);
});
afterAll(async () => {
  await api.close();
  await w.db.end();
});

let nextUpdate = 1;
const say = async (text: string, chatId = 501) => {
  updates.push({ update_id: nextUpdate++, message: { message_id: nextUpdate, chat: { id: chatId, type: 'private' }, text } });
  await w.app.telegram!.pollOnce(0);
};
const press = async (data: string, chatId = 501) => {
  updates.push({ update_id: nextUpdate++, callback_query: { id: `cb${nextUpdate}`, data, message: { message_id: 9, chat: { id: chatId, type: 'private' } } } });
  await w.app.telegram!.pollOnce(0);
};
const sentTo = (chatId: number) => telegramSent.filter((s) => s.method === 'sendMessage' && s.body.chat_id === String(chatId));
const signed = (body: unknown) => {
  const raw = JSON.stringify(body);
  return { raw, sig: `sha256=${createHmac('sha256', WA.appSecret).update(raw).digest('hex')}` };
};
const waDeliver = async (body: unknown) => {
  const { raw, sig } = signed(body);
  const res = await api.inject({ method: 'POST', url: '/channels/whatsapp', payload: raw, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig } });
  expect(res.statusCode).toBe(200);
  await new Promise((r) => setTimeout(r, 50));
};
const waText = (fromUserId: string, text: string, id: string) => ({
  entry: [{ changes: [{ value: { messages: [{ from_user_id: fromUserId, id, type: 'text', text: { body: text } }] }, field: 'messages' }] }],
});

describe('the admin sets the bot and the number', () => {
  it('only an admin can, and the view never contains a key', async () => {
    expect((await api.inject({ method: 'GET', url: '/api/admin/chat-channels', headers: auth(w.tokens.alice) })).statusCode).toBe(403);
    expect((await api.inject({ method: 'PUT', url: '/api/admin/chat-channels/telegram', headers: auth(w.tokens.approver), payload: { botToken: TG_TOKEN } })).statusCode).toBe(403);
    const view = (await api.inject({ method: 'GET', url: '/api/admin/chat-channels', headers: auth(w.tokens.admin) })).json();
    expect(view.telegram).toEqual({ source: null, bot: null });
    expect(view.whatsapp.source).toBeNull();
    expect(view.whatsapp.webhookUrl).toMatch(/\/channels\/whatsapp$/);
  });

  it('checks a Telegram token with Telegram before keeping it, then uses it without a restart', async () => {
    const bad = await api.inject({ method: 'PUT', url: '/api/admin/chat-channels/telegram', headers: auth(w.tokens.admin), payload: { botToken: '999999:not-a-real-token-abcdefgh' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('telegram_token_rejected');
    const ok = await api.inject({ method: 'PUT', url: '/api/admin/chat-channels/telegram', headers: auth(w.tokens.admin), payload: { botToken: TG_TOKEN } });
    expect(ok.json()).toEqual({ bot: 'org_bot' });
    expect((await api.inject({ method: 'GET', url: '/api/chat-channels', headers: auth(w.tokens.alice) })).json()).toEqual({ telegram: true, whatsapp: false });
    const view = (await api.inject({ method: 'GET', url: '/api/admin/chat-channels', headers: auth(w.tokens.admin) })).json();
    expect(view.telegram).toEqual({ source: 'admin', bot: 'org_bot' });
    // Stored encrypted; the token is in no response and not in the database as text.
    const raw = JSON.stringify((await w.db.query(`SELECT value FROM org_settings WHERE key = 'chat_channels'`)).rows);
    expect(raw).not.toContain(TG_TOKEN.split(':')[1]);
    expect(JSON.stringify(view)).not.toContain(TG_TOKEN.split(':')[1]);
    const audited = (await w.db.query(`SELECT action FROM audit_events WHERE action LIKE 'chat.%'`)).rows.map((r) => r.action);
    expect(audited).toContain('chat.telegram_set');
  });

  it('sets WhatsApp: every key is needed the first time, and left out later to keep it', async () => {
    const { token: _t, ...noToken } = WA;
    const missing = await api.inject({ method: 'PUT', url: '/api/admin/chat-channels/whatsapp', headers: auth(w.tokens.admin), payload: noToken });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().detail).toContain('token is required');
    expect((await api.inject({ method: 'PUT', url: '/api/admin/chat-channels/whatsapp', headers: auth(w.tokens.admin), payload: WA })).statusCode).toBe(204);
    // Changing only the template keeps the keys.
    expect(
      (await api.inject({ method: 'PUT', url: '/api/admin/chat-channels/whatsapp', headers: auth(w.tokens.admin), payload: { phoneNumberId: WA.phoneNumberId, number: WA.number, template: { name: 'dittoly_update', language: 'en' } } })).statusCode,
    ).toBe(204);
    const view = (await api.inject({ method: 'GET', url: '/api/admin/chat-channels', headers: auth(w.tokens.admin) })).json();
    expect(view.whatsapp).toMatchObject({ source: 'admin', phoneNumberId: WA.phoneNumberId, number: WA.number, apiVersion: 'v27.0', template: { name: 'dittoly_update', language: 'en' } });
    for (const secret of [WA.token, WA.appSecret, WA.verifyToken]) expect(JSON.stringify(view)).not.toContain(secret);
    // Meta's subscription check works with the stored verify token.
    const check = await api.inject({ method: 'GET', url: `/channels/whatsapp?hub.mode=subscribe&hub.verify_token=${WA.verifyToken}&hub.challenge=42` });
    expect(check.body).toBe('42');
  });

  it("another server of the organization picks the setting up on its next pass", async () => {
    const otherChats = new ChatChannels(w.db, () => w.app.deviceCommands);
    const other = new ChatSettings(w.db, w.app.cipher, async () => new Response('{"ok":true,"result":{"username":"org_bot"}}'), otherChats, { telegram: null, whatsapp: null });
    expect(other.telegram).toBeNull();
    await other.refresh();
    expect(other.telegram).not.toBeNull();
    expect(other.whatsapp).not.toBeNull();
    expect([...otherChats.senders.keys()].sort()).toEqual(['telegram', 'whatsapp']);
  });
});

describe('notifications in a linked chat', () => {
  it('a linked Telegram chat gets the notifications of runs started anywhere', async () => {
    const link = (await api.inject({ method: 'POST', url: '/api/me/chat-links', headers: auth(w.tokens.approver), payload: { channel: 'telegram' } })).json();
    expect(link.url).toMatch(/^https:\/\/t\.me\/org_bot\?start=/);
    await say(`/start ${link.code}`);
    expect(sentTo(501).at(-1)!.body.text).toContain('Linked to Dittoly as approver');

    // Alice starts the release from the portal; it waits for a sign-off from an approver.
    const v = await approvedReleaseFlow(w);
    const runId = await w.app.engine.startRun(v.id, w.alice.id, releaseInputs);
    await w.app.worker.drain();
    const asked = sentTo(501).at(-1)!.body;
    expect(asked.text).toMatch(/waiting for your approval.*Approve ".* in Release coordination"\? Yes to approve, or open it: http/);
    expect(asked.reply_markup).toMatchObject({ inline_keyboard: [[{ text: 'Yes' }, { text: 'No' }]] });

    // Yes approves it, as the approver; the run goes on.
    const yes = (asked.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0]![0]!.callback_data;
    await press(yes);
    expect(sentTo(501).at(-1)!.body.text).toBe('Approved. The run continues.');
    await w.app.worker.drain();
    expect((await w.db.query(`SELECT status FROM runs WHERE id = $1`, [runId])).rows[0].status).not.toBe('waiting');
    const decided = (await w.db.query(`SELECT action FROM audit_events WHERE action = 'device.gate' AND actor_id = $1`, [w.approver.id])).rows;
    expect(decided.length).toBe(1);
  });

  it('No leaves the sign-off waiting, and a member can turn chat messages off', async () => {
    // The release has merge requests to merge again, so it stops at its sign-off.
    for (const mr of w.fake.mrs) mr.state = 'opened';
    const v = await approvedReleaseFlow(w);
    const runId = await w.app.engine.startRun(v.id, w.alice.id, releaseInputs);
    await w.app.worker.drain();
    const asked = sentTo(501).at(-1)!.body;
    const no = (asked.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0]![1]!.callback_data;
    await press(no);
    expect(sentTo(501).at(-1)!.body.text).toBe('OK, cancelled. Nothing was changed.');
    expect((await w.db.query(`SELECT status, wait_reason FROM runs WHERE id = $1`, [runId])).rows[0]).toEqual({ status: 'waiting', wait_reason: 'approval' });

    expect((await api.inject({ method: 'PUT', url: '/api/me/settings', headers: auth(w.tokens.approver), payload: { chatNotifications: false } })).statusCode).toBe(204);
    expect((await api.inject({ method: 'GET', url: '/api/me/settings', headers: auth(w.tokens.approver) })).json()).toMatchObject({ chatNotifications: false, chatConfigured: true });
    const before = sentTo(501).length;
    const v2 = await approvedReleaseFlow(w);
    await w.app.engine.startRun(v2.id, w.alice.id, releaseInputs);
    await w.app.worker.drain();
    expect(sentTo(501).length).toBe(before);
    await api.inject({ method: 'PUT', url: '/api/me/settings', headers: auth(w.tokens.approver), payload: { chatNotifications: true } });
  });

  it('a retried delivery does not send the same notification to a chat twice', async () => {
    const before = sentTo(501).length;
    const { rows } = await w.db.query<{ id: string }>(`INSERT INTO notifications (member_id, kind) VALUES ($1, 'module_review_needed') RETURNING id`, [w.approver.id]);
    await w.app.delivery.deliver(String(rows[0]!.id));
    await w.app.delivery.deliver(String(rows[0]!.id));
    expect(sentTo(501).length).toBe(before + 1);
    expect(sentTo(501).at(-1)!.body.text).toContain('A module is waiting for admin review.');
  });
});

describe('WhatsApp, as Meta works now', () => {
  it('knows a person by their business-scoped user ID and answers to it', async () => {
    const link = (await api.inject({ method: 'POST', url: '/api/me/chat-links', headers: auth(w.tokens.alice), payload: { channel: 'whatsapp' } })).json();
    expect(link.url).toMatch(/^https:\/\/wa\.me\/919800000000\?text=link%20/);
    // A person who uses a WhatsApp username: Meta sends their BSUID and no phone number.
    await waDeliver(waText('IN.13491208655302741918', `link ${link.code}`, 'wamid.link1'));
    const reply = whatsappSent.at(-1)!;
    expect(reply.path).toBe(`/v27.0/${WA.phoneNumberId}/messages`);
    expect(reply.body).toMatchObject({ messaging_product: 'whatsapp', recipient_type: 'individual', recipient: 'IN.13491208655302741918', type: 'text' });
    expect(reply.body).not.toHaveProperty('to');
    expect((reply.body.text as { body: string }).body).toContain('Linked to Dittoly as alice');
  });

  it('a phone number still goes in "to"', async () => {
    whatsappSent.length = 0;
    await w.app.whatsapp!.send('919811111111', 'hello');
    expect(whatsappSent[0]!.body).toMatchObject({ to: '919811111111', type: 'text' });
    expect(whatsappSent[0]!.body).not.toHaveProperty('recipient');
  });

  it('inside 24 hours a notification is a normal message; after that, the template', async () => {
    const send = async () => {
      whatsappSent.length = 0;
      const { rows } = await w.db.query<{ id: string }>(`INSERT INTO notifications (member_id, kind) VALUES ($1, 'watch_failed') RETURNING id`, [w.alice.id]);
      await w.app.delivery.deliver(String(rows[0]!.id));
      return whatsappSent;
    };
    let sent = await send();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.type).toBe('text');

    await w.db.query(`UPDATE devices SET last_seen_at = now() - interval '2 days' WHERE channel = 'whatsapp'`);
    sent = await send();
    expect(sent[0]!.body).toMatchObject({
      recipient: 'IN.13491208655302741918',
      type: 'template',
      template: { name: 'dittoly_update', language: { code: 'en' }, components: [{ type: 'body', parameters: [{ type: 'text' }] }] },
    });
    const param = (sent[0]!.body.template as { components: { parameters: { text: string }[] }[] }).components[0]!.parameters[0]!.text;
    expect(param).toContain('A watch that starts a Flow');
    expect(param).not.toMatch(/[\n\t]/);

    // Meta says the window closed although our clock says it is open: the template goes instead.
    await w.db.query(`UPDATE devices SET last_seen_at = now() - interval '1 hour' WHERE channel = 'whatsapp'`);
    whatsappReject = { status: 400, code: 131047 };
    sent = await send();
    expect(sent.map((s) => s.body.type)).toEqual(['template']);
  });

  it('without a template, a notification after 24 hours is skipped, not retried', async () => {
    await api.inject({ method: 'PUT', url: '/api/admin/chat-channels/whatsapp', headers: auth(w.tokens.admin), payload: { phoneNumberId: WA.phoneNumberId, number: WA.number, template: null } });
    await w.db.query(`UPDATE devices SET last_seen_at = now() - interval '2 days' WHERE channel = 'whatsapp'`);
    whatsappSent.length = 0;
    const { rows } = await w.db.query<{ id: string }>(`INSERT INTO notifications (member_id, kind) VALUES ($1, 'watch_failed') RETURNING id`, [w.alice.id]);
    await expect(w.app.delivery.deliver(String(rows[0]!.id))).resolves.toBeUndefined();
    expect(whatsappSent).toHaveLength(0);
  });

  it('the test button sends to your own linked chat', async () => {
    await w.db.query(`UPDATE devices SET last_seen_at = now() WHERE channel = 'whatsapp'`);
    whatsappSent.length = 0;
    const r = await api.inject({ method: 'POST', url: '/api/me/chat-test', headers: auth(w.tokens.alice), payload: { channel: 'whatsapp' } });
    expect(r.json()).toEqual({ results: ['sent'] });
    expect((whatsappSent[0]!.body.text as { body: string }).body).toContain('Test from Dittoly');
    expect((await api.inject({ method: 'POST', url: '/api/me/chat-test', headers: auth(w.tokens.bob), payload: { channel: 'whatsapp' } })).json().error).toBe('chat_not_linked');
  });

  it('a template parameter is one line', () => {
    expect(templateParam('a\nb\t\tc   d')).toBe('a b c d');
    expect(templateParam('x'.repeat(2000))).toHaveLength(700);
  });
});

describe('changing or removing the bot', () => {
  it('a new Telegram bot reads its own updates from the start; removing it falls back to the configuration', async () => {
    await api.inject({ method: 'PUT', url: '/api/admin/chat-channels/telegram', headers: auth(w.tokens.admin), payload: { botToken: TG_OTHER } });
    expect(await w.app.telegram!.botUsername()).toBe('other_bot');
    // The first bot's last update id does not make the new bot skip its first updates.
    updates.push({ update_id: 1, message: { message_id: 1, chat: { id: 900, type: 'private' }, text: '/help' } });
    expect(await w.app.telegram!.pollOnce(0)).toBe(1);
    expect(telegramSent.at(-1)!.bot).toBe(TG_OTHER);

    expect((await api.inject({ method: 'DELETE', url: '/api/admin/chat-channels/telegram', headers: auth(w.tokens.admin) })).statusCode).toBe(204);
    expect(w.app.telegram).toBeNull();
    expect((await api.inject({ method: 'GET', url: '/api/chat-channels', headers: auth(w.tokens.alice) })).json()).toEqual({ telegram: false, whatsapp: true });
    expect((await api.inject({ method: 'DELETE', url: '/api/admin/chat-channels/whatsapp', headers: auth(w.tokens.admin) })).statusCode).toBe(204);
    expect((await w.db.query(`SELECT count(*)::int AS n FROM org_settings WHERE key = 'chat_channels'`)).rows[0].n).toBe(0);
  });
});
