/**
 * Builds the training data for a local command model (src/training/commands.ts) with a strong "teacher" model.
 *
 *   DITTOLY_TEACHER_PROVIDER=anthropic ANTHROPIC_API_KEY=... npm run training:commands -- --contexts 300 --out data/commands
 *
 * Options: --contexts N (made-up workspaces, default 200), --per-language N (utterances per language and
 * workspace, default 6), --seed N (default 1), --out DIR (default training-data/commands).
 * Teacher: DITTOLY_TEACHER_PROVIDER (anthropic, openai, ollama, claude-cli, codex-cli; default anthropic) and
 * DITTOLY_TEACHER_MODEL. Writes train.jsonl, valid.jsonl and test.jsonl (mlx-lm's chat format), test.meta.jsonl
 * (the test set with what each example is, for reports) and stats.json.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createProvider } from '../../src/ai/factory.js';
import { AI_PROVIDERS, type AiProviderId } from '../../src/config.js';
import { commandDataset, splitByContext, toJsonl } from '../../src/training/commands.js';

const { values } = parseArgs({
  options: {
    contexts: { type: 'string', default: '200' },
    'per-language': { type: 'string', default: '6' },
    seed: { type: 'string', default: '1' },
    out: { type: 'string', default: 'training-data/commands' },
  },
});
const id = (process.env.DITTOLY_TEACHER_PROVIDER ?? 'anthropic') as AiProviderId;
if (!AI_PROVIDERS.includes(id) || id === 'none' || id === 'mock') {
  console.error(`DITTOLY_TEACHER_PROVIDER must be one of ${AI_PROVIDERS.filter((p) => p !== 'none' && p !== 'mock').join(', ')}`);
  process.exit(2);
}
const teacher = createProvider('local', id, { model: process.env.DITTOLY_TEACHER_MODEL, ollamaUrl: process.env.DITTOLY_OLLAMA_URL })!;
const out = path.resolve(values.out);
mkdirSync(out, { recursive: true });

const { examples, stats } = await commandDataset({
  teacher,
  contexts: Number(values.contexts),
  perLanguage: Number(values['per-language']),
  seed: Number(values.seed),
  onProgress: (s) => process.stderr.write(`\rworkspaces ${s.contexts}/${values.contexts} · kept ${s.kept} of ${s.asked}`),
});
process.stderr.write('\n');
const sets = splitByContext(examples);
writeFileSync(path.join(out, 'train.jsonl'), toJsonl(sets.train));
writeFileSync(path.join(out, 'valid.jsonl'), toJsonl(sets.valid));
writeFileSync(path.join(out, 'test.jsonl'), toJsonl(sets.test));
writeFileSync(path.join(out, 'test.meta.jsonl'), toJsonl(sets.test, true));
writeFileSync(path.join(out, 'stats.json'), JSON.stringify({ teacher: `${id}:${process.env.DITTOLY_TEACHER_MODEL ?? 'default'}`, seed: Number(values.seed), ...stats, sizes: { train: sets.train.length, valid: sets.valid.length, test: sets.test.length } }, null, 2) + '\n');
console.log(`Wrote ${examples.length} examples to ${out} (train ${sets.train.length}, valid ${sets.valid.length}, test ${sets.test.length}).`);
