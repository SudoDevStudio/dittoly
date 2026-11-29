import { useState, type ReactNode } from 'react';
import { api, post } from './api';
import { Card, Empty, ErrorText, Status, useAction, useLoad, When } from './components';
import { FlowUrlsCard } from './FlowUrls';
import { Icon } from './ui';
import { WatchesCard } from './Watches';
import { browserTimeZone, cronOf, DEFAULT_RULE, describeCron, laterChoices, REPEATS, toLocalInput, WEEKDAYS, type RepeatRule } from './run-when';

/**
 * Next to "Run now": choose when the Flow runs instead. Once at a date and time, once a bit
 * later, on a repeat, when something happens (a watch), or when another system calls it (a Flow URL).
 * Schedules run as the person who makes them, on this exact version, with the inputs in the form.
 */

export interface Schedule {
  id: string;
  flowVersionId: string;
  cron: string | null;
  runAt: string | null;
  timezone: string;
  enabled: boolean;
  disabledReason: string | null;
  nextRunAt: string;
  lastRunAt: string | null;
  lastRunId: string | null;
}

type Choice = 'at' | 'later' | 'repeat' | 'event' | 'call';

const CHOICES: { id: Choice; icon: string; title: string; hint: string }[] = [
  { id: 'at', icon: 'clock', title: 'At a date and time', hint: 'You pick the day and the time' },
  { id: 'later', icon: 'delay', title: 'Once, a bit later', hint: 'In an hour, tonight, tomorrow morning…' },
  { id: 'repeat', icon: 'refresh', title: 'On a repeat', hint: 'Every day, every Monday, every month…' },
  { id: 'event', icon: 'eye', title: 'When something happens', hint: 'A new item in an app, a new email, a new file' },
  { id: 'call', icon: 'globe', title: 'When another system calls it', hint: 'A URL your other tools can call' },
];

const fmt = (d: Date | string) => new Date(d).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** What a schedule does, in words. */
export function scheduleText(s: Pick<Schedule, 'cron' | 'runAt' | 'timezone'>): ReactNode {
  if (s.runAt) return <>Once, {fmt(s.runAt)}</>;
  const words = describeCron(s.cron);
  return words ? <>{words} <span className="muted">({s.timezone})</span></> : <><code>{s.cron}</code> <span className="muted">({s.timezone})</span></>;
}

const REASON: Record<string, string> = {
  ran_once: 'done: it ran',
  flow_version_not_approved: 'stopped: this version is no longer approved',
  approval_hash_mismatch: 'stopped: this version changed after approval',
  invalid_inputs: 'stopped: its inputs no longer fit',
};

/** The schedules of these Flow versions: what each does, when it runs next, and turning it off or removing it. */
export function AutomaticRuns({ versionIds, schedules, onChange, empty, heading }: { versionIds: string[]; schedules: Schedule[] | null; onChange: () => void; empty?: ReactNode; heading?: string }) {
  const act = useAction();
  const mine = (schedules ?? []).filter((s) => versionIds.includes(s.flowVersionId));
  if (!mine.length) return empty ? <>{empty}</> : null;
  return (
    <>
      {heading ? <div className="eyebrow">{heading}</div> : null}
      <ul className="list" aria-label="Scheduled runs">
        {mine.map((s) => (
          <li key={s.id} className="run-when-item">
            <span className="run-when-what">
              <span>{scheduleText(s)}</span>
              <span className="muted">
                {s.enabled ? (s.runAt ? 'waiting' : <>next {fmt(s.nextRunAt)}</>) : REASON[s.disabledReason ?? ''] ?? s.disabledReason?.replace(/_/g, ' ') ?? 'off'}
                {s.lastRunAt ? <> · last ran <When at={s.lastRunAt} /></> : null}
              </span>
            </span>
            <span className="row">
              {s.enabled ? null : <Status value={s.disabledReason === 'ran_once' ? 'completed' : 'cancelled'} />}
              {s.disabledReason === 'ran_once' ? null : (
                <button
                  type="button"
                  disabled={act.busy}
                  onClick={() => act.run(async () => (await api(`/schedules/${s.id}`, { method: 'PATCH', body: { enabled: !s.enabled } }), onChange()), s.enabled ? 'Turned off' : 'Turned on')}
                >
                  {s.enabled ? 'Turn off' : 'Turn on'}
                </button>
              )}
              <button type="button" className="ghost" disabled={act.busy} onClick={() => act.run(async () => (await api(`/schedules/${s.id}`, { method: 'DELETE' }), onChange()), 'Removed')}>
                Remove
              </button>
            </span>
          </li>
        ))}
      </ul>
      <ErrorText>{act.error}</ErrorText>
    </>
  );
}

/** A repeat, built from plain choices, with the next runs shown before it is saved. */
function RepeatPicker({ rule, setRule, timezone }: { rule: RepeatRule; setRule: (r: RepeatRule) => void; timezone: string }) {
  let cron = '';
  let problem: string | null = null;
  try {
    cron = cronOf(rule);
  } catch (e) {
    problem = (e as Error).message;
  }
  const upcoming = useLoad(
    () => (problem || !cron ? Promise.resolve(null) : api<{ runs: string[] }>(`/schedules/upcoming?cron=${encodeURIComponent(cron)}&timezone=${encodeURIComponent(timezone)}`)),
    [cron, timezone, problem],
  );
  const set = (patch: Partial<RepeatRule>) => setRule({ ...rule, ...patch });
  return (
    <div className="stack">
      <div className="row">
        <div className="field">
          <label htmlFor="repeat-every">How often</label>
          <select id="repeat-every" value={rule.every} onChange={(e) => set({ every: e.target.value as RepeatRule['every'], ...(e.target.value === 'custom' && !problem ? { cron } : {}) })}>
            {REPEATS.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
          </select>
        </div>
        {rule.every === 'weekly' ? (
          <div className="field">
            <label htmlFor="repeat-weekday">On</label>
            <select id="repeat-weekday" value={rule.weekday} onChange={(e) => set({ weekday: Number(e.target.value) })}>
              {WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
            </select>
          </div>
        ) : null}
        {rule.every === 'monthly' ? (
          <div className="field">
            <label htmlFor="repeat-day">On day</label>
            <select id="repeat-day" value={rule.day} onChange={(e) => set({ day: Number(e.target.value) })}>
              {Array.from({ length: 28 }, (_, i) => i + 1).map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
          </div>
        ) : null}
        {rule.every === 'hourly' ? (
          <div className="field">
            <label htmlFor="repeat-minute">At minute</label>
            <select id="repeat-minute" value={rule.time.split(':')[1] ?? '00'} onChange={(e) => set({ time: `00:${e.target.value}` })}>
              {['00', '05', '10', '15', '20', '30', '45'].map((m) => <option key={m} value={m}>:{m}</option>)}
            </select>
          </div>
        ) : rule.every !== 'custom' ? (
          <div className="field">
            <label htmlFor="repeat-time">At</label>
            <input id="repeat-time" type="time" value={rule.time} onChange={(e) => set({ time: e.target.value })} />
          </div>
        ) : (
          <div className="field">
            <label htmlFor="repeat-cron">Cron (minute hour day month weekday)</label>
            <input id="repeat-cron" value={rule.cron} placeholder="0 9 * * 1-5" onChange={(e) => set({ cron: e.target.value })} />
          </div>
        )}
      </div>
      {problem ? (
        <p className="error">{problem}</p>
      ) : upcoming.error ? (
        <p className="error">{upcoming.error}</p>
      ) : upcoming.data ? (
        <p className="muted" aria-label="Next runs">Next runs: {upcoming.data.runs.map(fmt).join(' · ')}</p>
      ) : null}
    </div>
  );
}

/**
 * The choices behind "Choose when…". `ready` checks the run form (and shows its problems); a
 * schedule keeps the inputs in it. With `triggersHere` false, watches and Flow URLs are not
 * repeated here: the page already shows them, and the choice jumps there.
 */
export function RunWhenPanel({
  versionId,
  flowId,
  version,
  definitionInputs,
  inputs,
  ready,
  triggersHere,
  onScheduled,
  onClose,
}: {
  versionId: string;
  flowId: string;
  version: number;
  definitionInputs: unknown;
  inputs: Record<string, unknown>;
  ready: () => boolean;
  triggersHere: boolean;
  onScheduled: () => void;
  onClose: () => void;
}) {
  const [choice, setChoice] = useState<Choice | null>(null);
  const [at, setAt] = useState('');
  const [later, setLater] = useState<Date | null>(null);
  const [rule, setRule] = useState<RepeatRule>(DEFAULT_RULE);
  const [timezone, setTimezone] = useState(browserTimeZone);
  const act = useAction();
  const choices = laterChoices(new Date());

  const pick = (c: Choice) => {
    if (!triggersHere && (c === 'event' || c === 'call')) {
      document.getElementById(c === 'event' ? 'watches' : 'flow-urls')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    setChoice(c);
  };

  const schedule = (body: Record<string, unknown>, done: string) => {
    if (!ready()) return;
    act.run(async () => {
      await post('/schedules', { flowVersionId: versionId, inputs, ...body });
      setAt('');
      setLater(null);
      onScheduled();
    }, done);
  };

  return (
    <div className="run-when stack" role="region" aria-label="Choose when it runs">
      <div className="row between">
        <strong>When should it run?</strong>
        <button type="button" className="ghost" onClick={onClose}><Icon name="close" size={14} />Close</button>
      </div>
      <div className="run-when-choices" role="radiogroup" aria-label="When it runs">
        {CHOICES.map((c) => (
          <button key={c.id} type="button" role="radio" aria-checked={choice === c.id} className={choice === c.id ? 'selected' : ''} onClick={() => pick(c.id)}>
            <Icon name={c.icon} size={16} />
            <span><strong>{c.title}</strong><span className="muted">{c.hint}</span></span>
          </button>
        ))}
      </div>

      {choice === 'at' ? (
        <div className="stack">
          <div className="field">
            <label htmlFor="run-at">Day and time <span className="muted">(your time, {browserTimeZone()})</span></label>
            <input id="run-at" type="datetime-local" min={toLocalInput(new Date())} value={at} onChange={(e) => setAt(e.target.value)} />
          </div>
          <div>
            <button type="button" className="primary" disabled={act.busy || !at} onClick={() => schedule({ runAt: new Date(at).toISOString(), timezone: browserTimeZone() }, `Scheduled for ${fmt(new Date(at))}`)}>
              <Icon name="clock" size={15} />Schedule it
            </button>
          </div>
        </div>
      ) : null}

      {choice === 'later' ? (
        <div className="stack">
          <div className="tabs" role="radiogroup" aria-label="When, later">
            {choices.map((c) => (
              <button key={c.label} type="button" role="radio" aria-checked={later?.getTime() === c.at.getTime()} className={later?.getTime() === c.at.getTime() ? 'selected' : ''} onClick={() => setLater(c.at)}>
                {c.label}
              </button>
            ))}
          </div>
          {later ? <p className="muted">Runs once, {fmt(later)}.</p> : null}
          <div>
            <button type="button" className="primary" disabled={act.busy || !later} onClick={() => later && schedule({ runAt: later.toISOString(), timezone: browserTimeZone() }, `Scheduled for ${fmt(later)}`)}>
              <Icon name="clock" size={15} />Schedule it
            </button>
          </div>
        </div>
      ) : null}

      {choice === 'repeat' ? (
        <div className="stack">
          <RepeatPicker rule={rule} setRule={setRule} timezone={timezone} />
          <div className="field">
            <label htmlFor="repeat-tz">Time zone</label>
            <input id="repeat-tz" value={timezone} onChange={(e) => setTimezone(e.target.value)} />
          </div>
          <div>
            <button
              type="button"
              className="primary"
              disabled={act.busy}
              onClick={() => {
                let cron: string;
                try {
                  cron = cronOf(rule);
                } catch (e) {
                  act.setError((e as Error).message);
                  return;
                }
                schedule({ cron, timezone }, 'Repeat added');
              }}
            >
              <Icon name="refresh" size={15} />Add repeat
            </button>
          </div>
        </div>
      ) : null}

      {choice === 'event' ? (
        triggersHere ? <WatchesCard flowVersionId={versionId} inputs={definitionInputs} /> : <p className="muted">Set it up under <a href="#watches">Watches</a>, below.</p>
      ) : null}
      {choice === 'call' ? (
        triggersHere ? (
          <FlowUrlsCard flowId={flowId} versions={[{ id: versionId, version, status: 'approved' }]} inputs={definitionInputs} />
        ) : (
          <p className="muted">Make one under <a href="#flow-urls">Flow URLs</a>, below.</p>
        )
      ) : null}
      {choice === 'at' || choice === 'later' || choice === 'repeat' ? (
        <p className="muted">It runs as you, on version {version}, with the inputs filled in above. If this version loses its approval, it stops and you are told.</p>
      ) : null}
      <ErrorText>{act.error}</ErrorText>
    </div>
  );
}

/** The list of a version's schedules, as its own card. */
export function ScheduledRunsCard({ versionIds, schedules, onChange, id }: { versionIds: string[]; schedules: Schedule[] | null; onChange: () => void; id?: string }) {
  return (
    <Card title={<><Icon name="clock" />Scheduled runs</>} {...(id ? { id } : {})}>
      <AutomaticRuns versionIds={versionIds} schedules={schedules} onChange={onChange} empty={<Empty>Nothing scheduled. Use “Choose when…” next to Run now.</Empty>} />
    </Card>
  );
}
