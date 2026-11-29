import { assertTeamMember } from '../core/teams.js';
import { randomUUID } from 'node:crypto';
import { CronExpressionParser } from 'cron-parser';
import { z } from 'zod';
import { audit } from '../core/audit.js';
import type { Cipher } from '../core/crypto.js';
import { AppError, badRequest, forbidden, notFound } from '../core/errors.js';
import { errorType, log } from '../core/log.js';
import type { Member } from '../core/members.js';
import { notify } from '../core/notify.js';
import type { Db } from '../db/db.js';
import type { FlowService } from '../flows/service.js';
import { ajv } from '../modules/manifest.js';
import type { Engine } from './engine.js';

export const createScheduleSchema = z
  .object({
    flowVersionId: z.string().uuid(),
    /** Standard 5-field cron expression: runs on a repeat. */
    cron: z.string().min(9).max(120).optional(),
    /** Or one time only, at this moment (ISO 8601 with a time zone offset). */
    runAt: z.string().datetime({ offset: true }).optional(),
    /** IANA time zone, e.g. Europe/Berlin. */
    timezone: z.string().min(1).max(64).default('UTC'),
    inputs: z.record(z.string(), z.unknown()).default({}),
  })
  .strict()
  .refine((s) => (s.cron === undefined) !== (s.runAt === undefined), 'give either cron or runAt');

/** How far ahead a one-time run can be set. */
const MAX_AHEAD_MS = 366 * 86_400_000;
/** A time picked a moment ago (the form took a while) still counts: it runs at the next tick. */
const GRACE_MS = 5 * 60_000;

/** When a one-time schedule runs. Throws if that is in the past or more than a year ahead. */
export function runOnceTime(runAt: string, now: Date): Date {
  const at = new Date(runAt);
  if (Number.isNaN(at.getTime())) throw badRequest('invalid_run_at');
  if (at.getTime() < now.getTime() - GRACE_MS) throw badRequest('run_at_in_past', 'pick a time that has not passed yet');
  if (at.getTime() > now.getTime() + MAX_AHEAD_MS) throw badRequest('run_at_too_far', 'pick a time within a year');
  return at;
}

interface ScheduleRow {
  id: string;
  flow_version_id: string;
  run_as: string;
  cron: string | null;
  run_at: Date | null;
  removed_at: Date | null;
  timezone: string;
  inputs_enc: string;
  enabled: boolean;
  disabled_reason: string | null;
  next_run_at: Date;
  last_run_at: Date | null;
  last_run_id: string | null;
}

const MIN_INTERVAL_MS = 60_000;

/** Next fire time after `from`. Throws on an invalid expression or one that fires more than once a minute. */
export function nextFireTime(cron: string, timezone: string, from: Date): Date {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) throw badRequest('invalid_cron', 'use a 5-field cron expression');
  let expr;
  try {
    expr = CronExpressionParser.parse(cron, { currentDate: from, tz: timezone, strict: false });
  } catch {
    throw badRequest('invalid_cron');
  }
  const first = expr.next().toDate();
  const second = expr.next().toDate();
  if (second.getTime() - first.getTime() < MIN_INTERVAL_MS) throw badRequest('cron_too_frequent');
  return first;
}

/** The next few times a repeat would run, to show before it is saved. Throws like nextFireTime. */
export function upcomingFireTimes(cron: string, timezone: string, from: Date, count = 3): Date[] {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
  } catch {
    throw badRequest('invalid_timezone');
  }
  const out: Date[] = [];
  let at = from;
  for (let i = 0; i < count; i++) {
    at = nextFireTime(cron, timezone, at);
    out.push(at);
  }
  return out;
}

const aad = (id: string) => `schedule:${id}:inputs`;

/**
 * Scheduled triggers. Like webhooks, a schedule fixes the Flow version and the
 * member it runs as when it is created. A schedule whose Flow version loses its
 * approval is disabled and its owner told; it never silently follows a new version.
 */
export class Scheduler {
  constructor(
    private readonly db: Db,
    private readonly cipher: Cipher,
    private readonly flows: FlowService,
    private readonly engine: Engine,
  ) {}

  async create(body: unknown, actor: Member) {
    const parsed = createScheduleSchema.safeParse(body);
    if (!parsed.success) throw badRequest('invalid_schedule');
    const s = parsed.data;
    // It runs as its creator, who must be in the Flow's team.
    await assertTeamMember(this.db, await this.flows.teamOfVersion(this.db, s.flowVersionId), actor);
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: s.timezone });
    } catch {
      throw badRequest('invalid_timezone');
    }
    const next = s.cron !== undefined ? nextFireTime(s.cron, s.timezone, new Date()) : runOnceTime(s.runAt!, new Date());
    const { version } = await this.flows.assertRunnable(this.db, s.flowVersionId);
    const problems = ajv.explain(version.definition.inputs, s.inputs);
    if (problems.length) throw badRequest('invalid_inputs', problems.join('; '));
    const id = randomUUID();
    await this.db.query(
      `INSERT INTO schedules (id, flow_version_id, run_as, cron, run_at, timezone, inputs_enc, next_run_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, s.flowVersionId, actor.id, s.cron?.trim() ?? null, s.cron === undefined ? next : null, s.timezone, this.cipher.encryptJson(s.inputs, aad(id)), next],
    );
    await audit(this.db, { actorId: actor.id, action: 'schedule.created', subjectType: 'trigger', subjectId: id, outcome: 'ok' });
    return { id, nextRunAt: next };
  }

  async list(actor: Member) {
    const { rows } = await this.db.query<ScheduleRow>(
      `SELECT * FROM schedules WHERE removed_at IS NULL AND (run_as = $1 OR $2) ORDER BY created_at`,
      [actor.id, actor.role === 'admin'],
    );
    return rows.map((r) => ({
      id: r.id,
      flowVersionId: r.flow_version_id,
      runAs: r.run_as,
      cron: r.cron,
      runAt: r.run_at,
      timezone: r.timezone,
      enabled: r.enabled,
      disabledReason: r.disabled_reason,
      nextRunAt: r.next_run_at,
      lastRunAt: r.last_run_at,
      lastRunId: r.last_run_id,
    }));
  }

  private async owned(id: string, actor: Member): Promise<ScheduleRow> {
    const row = (await this.db.query<ScheduleRow>(`SELECT * FROM schedules WHERE id = $1 AND removed_at IS NULL`, [id])).rows[0];
    if (!row) throw notFound('schedule');
    if (row.run_as !== actor.id && actor.role !== 'admin') throw forbidden();
    return row;
  }

  async setEnabled(id: string, actor: Member, enabled: boolean): Promise<void> {
    const row = await this.owned(id, actor);
    if (enabled) await this.flows.assertRunnable(this.db, row.flow_version_id);
    // A one-time schedule can be turned back on only while its time is still ahead.
    if (enabled && row.cron === null && (row.disabled_reason === 'ran_once' || row.run_at!.getTime() <= Date.now())) throw badRequest('run_at_in_past', 'its time has passed: add a new one');
    const next = !enabled ? row.next_run_at : row.cron !== null ? nextFireTime(row.cron, row.timezone, new Date()) : row.run_at!;
    await this.db.query(`UPDATE schedules SET enabled = $2, disabled_reason = NULL, next_run_at = $3 WHERE id = $1`, [id, enabled, next]);
    await audit(this.db, {
      actorId: actor.id,
      action: enabled ? 'schedule.enabled' : 'schedule.disabled',
      subjectType: 'trigger',
      subjectId: id,
      outcome: 'ok',
    });
  }

  /** Remove a schedule. Its row stays, turned off, so the runs it started still say where they came from. */
  async remove(id: string, actor: Member): Promise<void> {
    await this.owned(id, actor);
    await this.db.query(`UPDATE schedules SET enabled = false, removed_at = now() WHERE id = $1`, [id]);
    await audit(this.db, { actorId: actor.id, action: 'schedule.removed', subjectType: 'trigger', subjectId: id, outcome: 'ok' });
  }

  /**
   * Fire every due schedule once. A server that was down fires a missed
   * schedule once on return, not once per missed slot.
   */
  async tick(now = new Date()): Promise<number> {
    let fired = 0;
    for (let i = 0; i < 100; i++) {
      const row = (
        await this.db.query<ScheduleRow>(`SELECT * FROM schedules WHERE enabled AND next_run_at <= $1 ORDER BY next_run_at LIMIT 1`, [now])
      ).rows[0];
      if (!row) break;
      // Claim this slot: only one worker moves next_run_at forward (or, for a one-time schedule, turns it off),
      // so the slot fires once. No transaction stays open while the run starts (the embedded database has one backend).
      const claimed =
        row.cron === null
          ? await this.db.query(
              `UPDATE schedules SET enabled = false, disabled_reason = 'ran_once', last_run_at = $2 WHERE id = $1 AND enabled AND next_run_at <= $2`,
              [row.id, now],
            )
          : await this.db.query(
              `UPDATE schedules SET next_run_at = $2, last_run_at = $3 WHERE id = $1 AND enabled AND next_run_at <= $3`,
              [row.id, nextFireTime(row.cron, row.timezone, now), now],
            );
      if (!claimed.rowCount) continue;
      try {
        const inputs = this.cipher.decryptJson(row.inputs_enc, aad(row.id));
        const runId = await this.engine.startRun(row.flow_version_id, row.run_as, inputs, { actorId: row.run_as, scheduleId: row.id });
        await this.db.query(`UPDATE schedules SET last_run_id = $2 WHERE id = $1`, [row.id, runId]);
        fired++;
      } catch (err) {
        const code = err instanceof AppError ? err.code : errorType(err);
        // A Flow version that is no longer approved will never become runnable again.
        const permanent = code === 'flow_version_not_approved' || code === 'approval_hash_mismatch' || code === 'invalid_inputs';
        // A one-time schedule that could not start is off already; say why instead of 'ran_once'.
        if (permanent || row.cron === null) await this.db.query(`UPDATE schedules SET enabled = false, disabled_reason = $2 WHERE id = $1`, [row.id, code]);
        await audit(this.db, { actorId: null, action: 'schedule.fire_failed', subjectType: 'trigger', subjectId: row.id, outcome: 'failed', errorType: code });
        await notify(this.db, row.run_as, 'schedule_failed', {});
        log.warn('schedule_failed', { triggerId: row.id, errorType: code });
      }
    }
    return fired;
  }
}
