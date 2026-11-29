import { useState } from 'react';
import { api } from './api';
import { Card, ErrorText, Loading, useAction, useLoad, When } from './components';
import { Icon } from './ui';

/**
 * Admin page: the organization's Telegram bot and WhatsApp number. Keys are sent once, stored
 * encrypted and never shown again; a setting here takes precedence over the server's .env.
 */

type Source = 'admin' | 'environment' | null;
interface View {
  telegram: { source: Source; bot: string | null };
  whatsapp: { source: Source; phoneNumberId?: string; number?: string; apiVersion?: string; template?: { name: string; language: string } | null; webhookUrl: string; defaultApiVersion: string };
  updated: { by: string | null; at: string } | null;
}

const SOURCE: Record<Exclude<Source, null>, string> = { admin: 'set here', environment: 'from the server configuration (.env)' };

function SourceBadge({ source }: { source: Source }) {
  return source ? <span className="badge tone-ok">{SOURCE[source]}</span> : <span className="badge">not set up</span>;
}

export function ChatAppsCard() {
  const view = useLoad(() => api<View>('/admin/chat-channels'));
  const act = useAction();
  const [botToken, setBotToken] = useState('');
  const [wa, setWa] = useState<Record<string, string>>({});
  const v = view.data;
  if (!v) return <Card title={<><Icon name="phone" />Chat apps</>}>{view.error ? <ErrorText>{view.error}</ErrorText> : <Loading />}</Card>;
  const field = (k: string) => wa[k] ?? (k === 'templateLanguage' ? v.whatsapp.template?.language ?? 'en' : k === 'templateName' ? v.whatsapp.template?.name ?? '' : (v.whatsapp as unknown as Record<string, string | undefined>)[k] ?? '');
  const set = (k: string) => (e: { target: { value: string } }) => setWa((x) => ({ ...x, [k]: e.target.value }));
  const stored = v.whatsapp.source === 'admin';

  const saveWhatsApp = () =>
    act.run(async () => {
      const secret = (k: string) => (wa[k]?.trim() ? { [k]: wa[k]!.trim() } : {});
      const templateName = field('templateName').trim();
      await api('/admin/chat-channels/whatsapp', {
        method: 'PUT',
        body: {
          phoneNumberId: field('phoneNumberId').trim(),
          number: field('number').trim().replace(/^\+/, ''),
          ...secret('token'),
          ...secret('appSecret'),
          ...secret('verifyToken'),
          ...(field('apiVersion').trim() ? { apiVersion: field('apiVersion').trim() } : {}),
          template: templateName ? { name: templateName, language: field('templateLanguage').trim() || 'en' } : null,
        },
      });
      setWa({});
      view.reload();
    }, 'WhatsApp saved');

  return (
    <Card title={<><Icon name="phone" />Chat apps</>} actions={v.updated ? <span className="muted">updated by {v.updated.by ?? 'unknown'} <When at={v.updated.at} /></span> : null}>
      <p className="muted">
        People link their own Telegram or WhatsApp chat (My credentials → Phone, glasses &amp; chat apps), then run Flows from it, get their notifications
        there and approve sign-offs with a Yes. Keys are stored encrypted and never shown again. A setting here takes precedence over the server&apos;s .env.
      </p>

      <h3>Telegram <SourceBadge source={v.telegram.source} /> {v.telegram.bot ? <span className="muted">@{v.telegram.bot}</span> : null}</h3>
      <p className="muted">Free. Create a bot with <strong>@BotFather</strong> in Telegram and paste its token. This server reads the bot itself, so it needs no public address; only one server may read a bot, and the bot must have no webhook.</p>
      <form className="row" onSubmit={(e) => { e.preventDefault(); act.run(async () => { const r = await api<{ bot: string }>('/admin/chat-channels/telegram', { method: 'PUT', body: { botToken: botToken.trim() } }); setBotToken(''); view.reload(); return r; }, (r) => `Telegram connected as @${r.bot}`); }}>
        <div className="field">
          <label htmlFor="tg-token">Bot token</label>
          <input id="tg-token" type="password" autoComplete="off" value={botToken} placeholder={v.telegram.source ? 'set: paste a new token to replace it' : '123456789:AA…'} onChange={(e) => setBotToken(e.target.value)} />
        </div>
        <button type="submit" className="primary" disabled={act.busy || !botToken.trim()}>Save</button>
        {v.telegram.source === 'admin' ? <button type="button" className="ghost" disabled={act.busy} onClick={() => act.run(async () => { await api('/admin/chat-channels/telegram', { method: 'DELETE' }); view.reload(); }, 'Telegram setting removed')}>Remove</button> : null}
      </form>

      <h3>WhatsApp <SourceBadge source={v.whatsapp.source} /> {v.whatsapp.number ? <span className="muted">+{v.whatsapp.number}</span> : null}</h3>
      <p className="muted">
        The WhatsApp Business Platform (Cloud API) from Meta, with the organization&apos;s own Meta app and number. <strong>Meta charges per message</strong> (see its pricing page).
        It needs this server on a public https address: in the Meta app (WhatsApp → Configuration), set the callback URL and the verify token below and subscribe to <code>messages</code>.
      </p>
      <div className="field">
        <span className="label">Callback URL</span>
        <div className="row"><code>{v.whatsapp.webhookUrl}</code><button type="button" className="ghost" onClick={() => act.run(() => navigator.clipboard.writeText(v.whatsapp.webhookUrl), 'Copied')}>Copy</button></div>
      </div>
      <div className="grid">
        <div className="field"><label htmlFor="wa-pnid">Phone number ID</label><input id="wa-pnid" inputMode="numeric" value={field('phoneNumberId')} onChange={set('phoneNumberId')} /></div>
        <div className="field"><label htmlFor="wa-number">Business number (with country code)</label><input id="wa-number" inputMode="numeric" placeholder="919812345678" value={field('number')} onChange={set('number')} /></div>
        <div className="field"><label htmlFor="wa-token">Access token</label><input id="wa-token" type="password" autoComplete="off" placeholder={stored ? 'set: leave empty to keep' : 'a permanent system user token'} value={wa.token ?? ''} onChange={set('token')} /></div>
        <div className="field"><label htmlFor="wa-secret">App secret</label><input id="wa-secret" type="password" autoComplete="off" placeholder={stored ? 'set: leave empty to keep' : 'App settings → Basic'} value={wa.appSecret ?? ''} onChange={set('appSecret')} /></div>
        <div className="field"><label htmlFor="wa-verify">Verify token</label><input id="wa-verify" type="password" autoComplete="off" placeholder={stored ? 'set: leave empty to keep' : 'any long random text, also typed in Meta'} value={wa.verifyToken ?? ''} onChange={set('verifyToken')} /></div>
        <div className="field"><label htmlFor="wa-version">Graph API version</label><input id="wa-version" placeholder={v.whatsapp.defaultApiVersion} value={field('apiVersion')} onChange={set('apiVersion')} /></div>
      </div>
      <p className="muted">
        Meta allows a normal message only within 24 hours of the person&apos;s last message. For notifications after that, create a <strong>utility</strong> template whose body has one
        parameter, for example <code>Dittoly: {'{{1}}'}</code>, and name it here once Meta has approved it. Without one, those notifications are not sent to WhatsApp.
      </p>
      <div className="grid">
        <div className="field"><label htmlFor="wa-template">Template name (optional)</label><input id="wa-template" placeholder="dittoly_update" value={field('templateName')} onChange={set('templateName')} /></div>
        <div className="field"><label htmlFor="wa-template-lang">Template language</label><input id="wa-template-lang" className="narrow" value={field('templateLanguage')} onChange={set('templateLanguage')} /></div>
      </div>
      <div className="row">
        <button type="button" className="primary" disabled={act.busy || !field('phoneNumberId') || !field('number')} onClick={saveWhatsApp}>Save WhatsApp</button>
        {stored ? <button type="button" className="ghost" disabled={act.busy} onClick={() => act.run(async () => { await api('/admin/chat-channels/whatsapp', { method: 'DELETE' }); setWa({}); view.reload(); }, 'WhatsApp setting removed')}>Remove</button> : null}
      </div>
      <ErrorText>{act.error ?? view.error}</ErrorText>
    </Card>
  );
}
