import { describe, expect, it } from 'vitest';
import { commandMessages, COMMAND_RESPONSE_SCHEMA, type Command, type CommandContext } from '../src/ai/command.js';
import type { AiProvider, JsonRequest } from '../src/ai/provider.js';
import { commandDataset, commandProblems, seeded, splitByContext, syntheticContext, toJsonl } from '../src/training/commands.js';

/** Training data for a local command model: Dittoly's own prompt, a teacher's answers, only what the server would accept. */

const ctx: CommandContext = {
  flows: [
    { versionId: '11111111-1111-4111-8111-111111111111', name: 'Release notes', version: 2, description: 'Posts release notes.', inputs: { type: 'object', properties: { release: { type: 'string' } }, required: ['release'] } },
    { versionId: '22222222-2222-4222-8222-222222222222', name: 'Invoice reminder', version: 1, description: 'Reminds.', inputs: { type: 'object', properties: { days: { type: 'integer', minimum: 1 } }, required: ['days'] } },
  ],
  runs: [{ runId: '33333333-3333-4333-8333-333333333333', flow: 'Release notes', status: 'succeeded', waitReason: null, startedAt: '2026-11-28T09:00:00.000Z' }],
  gates: [{ runId: '44444444-4444-4444-8444-444444444444', stepId: 'approve_production', title: 'Approve production deploy' }],
  inputs: [{ runId: '55555555-5555-4555-8555-555555555555', stepId: 'form', title: 'Fill in priority', fields: [{ name: 'priority', label: 'Priority', widget: 'select', options: ['low', 'high'] }] }],
  delegations: [{ id: '66666666-6666-4666-8666-666666666666', action: 'Post to #finance', from: 'Priya' }],
};
const cmd = (c: Partial<Command> & { action: Command['action'] }): Command => ({ say: '', ...c });

describe('the server\'s checks, applied to a teacher\'s answer', () => {
  it('keeps what the server would accept', () => {
    expect(commandProblems(cmd({ action: 'run_flow', versionId: ctx.flows[0]!.versionId, inputs: { release: '2.4' } }), ctx)).toEqual([]);
    // A required input left out is fine: the person is asked for it.
    expect(commandProblems(cmd({ action: 'run_flow', versionId: ctx.flows[1]!.versionId }), ctx)).toEqual([]);
    expect(commandProblems(cmd({ action: 'decide_gate', runId: ctx.gates[0]!.runId, stepId: 'approve_production', decision: 'approved' }), ctx)).toEqual([]);
    expect(commandProblems(cmd({ action: 'answer_input', runId: ctx.inputs[0]!.runId, stepId: 'form', values: { priority: 'high' } }), ctx)).toEqual([]);
    expect(commandProblems(cmd({ action: 'inbox' }), ctx)).toEqual([]);
  });

  it('refuses invented ids, inputs that are not the Flow\'s or do not fit, options not listed, and empty answers', () => {
    expect(commandProblems(cmd({ action: 'run_flow', versionId: '99999999-9999-4999-8999-999999999999' }), ctx)).toEqual(['versionId is not one of the Flows']);
    expect(commandProblems(cmd({ action: 'run_flow', versionId: ctx.flows[1]!.versionId, inputs: { days: 'seven' } }), ctx).join()).toMatch(/days/);
    expect(commandProblems(cmd({ action: 'run_flow', versionId: ctx.flows[1]!.versionId, inputs: { days: 0 } }), ctx).length).toBeGreaterThan(0);
    expect(commandProblems(cmd({ action: 'run_flow', versionId: ctx.flows[0]!.versionId, inputs: { release: '2.4', channel: 'x' } }), ctx)).toContain("input channel is not the Flow's");
    expect(commandProblems(cmd({ action: 'answer_input', runId: ctx.inputs[0]!.runId, stepId: 'form', values: { priority: 'urgent' } }), ctx)).toEqual(['priority: "urgent" is not an option']);
    expect(commandProblems(cmd({ action: 'decide_gate', runId: ctx.gates[0]!.runId, stepId: 'approve_production' }), ctx)).toEqual(['no decision']);
    expect(commandProblems(cmd({ action: 'decide_delegation', delegationId: 'nope', decision: 'approved' }), ctx)).toEqual(['not one of the requests']);
    expect(commandProblems(cmd({ action: 'status', runId: 'nope' }), ctx)).toEqual(['runId is not one of the runs']);
    expect(commandProblems(cmd({ action: 'reply', say: ' ' }), ctx)).toEqual(['a reply says nothing']);
  });
});

describe('made-up workspaces', () => {
  it('are the same for the same seed, with ids that never repeat', () => {
    const a = syntheticContext(seeded(7));
    expect(syntheticContext(seeded(7))).toEqual(a);
    expect(syntheticContext(seeded(8))).not.toEqual(a);
    const ids = [...a.flows.map((f) => f.versionId), ...a.runs.map((r) => r.runId), ...a.gates.map((g) => g.runId), ...a.delegations.map((d) => d.id)];
    expect(new Set(ids).size).toBe(ids.length);
    expect(a.flows.length).toBeGreaterThanOrEqual(2);
  });
});

/** A stand-in teacher: writes three utterances, then answers each from the prompt's own lists; one answer invents an id. */
class Teacher implements AiProvider {
  readonly id = 'mock' as const;
  readonly asked: JsonRequest[] = [];
  async generateJson(req: JsonRequest): Promise<Record<string, unknown>> {
    this.asked.push(req);
    if ('utterancesJson' in ((req.schema as { properties?: object }).properties ?? {})) {
      return { utterancesJson: JSON.stringify(['run the first flow', "what's waiting for me?", 'run the made-up one']) };
    }
    const said = /<<<SAID\n([\s\S]*?)\nSAID>>>/.exec(req.prompt)![1]!;
    const firstFlow = /versionId ([0-9a-f-]{36})/.exec(req.prompt)![1]!;
    const answer =
      said === 'run the first flow' ? { action: 'run_flow', versionId: firstFlow, say: '' }
      : said === 'run the made-up one' ? { action: 'run_flow', versionId: '99999999-9999-4999-8999-999999999999', say: '' }
      : { action: 'inbox', say: '' };
    return { commandJson: JSON.stringify(answer) };
  }
}

describe('the dataset', () => {
  it('asks the teacher Dittoly\'s own question, keeps what passes, and records the answer as Ollama returns it', async () => {
    const teacher = new Teacher();
    const { examples, stats } = await commandDataset({ teacher, contexts: 20, perLanguage: 3, seed: 3, languages: ['English', 'Punjabi in Latin letters'] });
    expect(stats).toMatchObject({ contexts: 20, asked: 120, kept: 80, refused: { server_would_refuse: 40 }, byAction: { run_flow: 40, inbox: 40 } });

    // The teacher got exactly the system prompt and schema the phone command uses.
    const asked = teacher.asked.find((r) => r.schema === COMMAND_RESPONSE_SCHEMA)!;
    expect(asked.system).toBe(commandMessages('x', ctx).system);

    const e = examples[0]!;
    expect(e.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant']);
    const said = /<<<SAID\n([\s\S]*?)\nSAID>>>/.exec(e.messages[1]!.content)![1]!;
    const answer = JSON.parse(e.messages[2]!.content);
    expect(Object.keys(answer)).toEqual(['commandJson']);
    expect(JSON.parse(answer.commandJson)).toMatchObject({ action: said === 'run the first flow' ? 'run_flow' : 'inbox', say: '' });
    // Only kept answers: none invents an id.
    expect(examples.some((x) => x.messages[2]!.content.includes('99999999'))).toBe(false);
  });

  it('splits by workspace, so the test set is workspaces the model never saw', async () => {
    const { examples } = await commandDataset({ teacher: new Teacher(), contexts: 30, perLanguage: 3, seed: 5, languages: ['English'] });
    const sets = splitByContext(examples);
    const of = (xs: typeof examples) => new Set(xs.map((x) => x.meta.context));
    const [train, valid, test] = [of(sets.train), of(sets.valid), of(sets.test)];
    for (const c of test) expect(train.has(c) || valid.has(c)).toBe(false);
    for (const c of valid) expect(train.has(c)).toBe(false);
    expect(sets.train.length).toBeGreaterThan(sets.test.length);

    const lines = toJsonl(sets.test).trim().split('\n').map((l) => JSON.parse(l));
    expect(Object.keys(lines[0])).toEqual(['messages']);
    expect(Object.keys(JSON.parse(toJsonl(sets.test, true).split('\n')[0]!))).toEqual(['messages', 'meta']);
  });
});
