# Training a local model

Dittoly can run on a model your organization runs itself (`DITTOLY_AI_PROVIDER=ollama`, see [install.md](install.md)). A small model does better at Dittoly's own jobs when it is trained on them. This repository builds the training data; training, export to Ollama and the evaluation live in [SudoDevStudio/dittoly-gemma](https://github.com/SudoDevStudio/dittoly-gemma).

## Phone, glasses and chat commands

The first job is the one behind the phone page, glasses and chat apps: turning what someone says ("release notes for 2.4 chala do") into one action ([phone-and-glasses.md](phone-and-glasses.md)). It is small, and a small model such as Gemma 4 E4B can learn it.

```
DITTOLY_TEACHER_PROVIDER=anthropic ANTHROPIC_API_KEY=... npm run training:commands -- --contexts 300 --out training-data/commands
```

- **Made-up workspaces, no organization data.** Each example is a generated workspace: Flows with their inputs, recent runs, sign-offs, forms and teammates' requests. No database is read.
- **Dittoly's own question.** A strong "teacher" model (`DITTOLY_TEACHER_PROVIDER` and `DITTOLY_TEACHER_MODEL`, any provider Dittoly supports) writes what people might say, in English, Punjabi (Latin letters and Gurmukhi) and Hindi, including unclear requests and attempts to trick it. It then answers each one with the exact system prompt and message Dittoly sends (`commandMessages` in `src/ai/command.ts`). What a model learns is what it is later asked.
- **Only answers the server would accept.** An answer is kept only when it passes the checks the server makes before anything happens (`commandProblems` in `src/training/commands.ts`):
  - ids are from the lists;
  - the inputs belong to the Flow and fit its schema;
  - a form's options are as listed;
  - a sign-off or request has a decision;
  - a reply says something.
  `stats.json` counts what was refused and why.
- **The output.** `train.jsonl`, `valid.jsonl` and `test.jsonl`, one chat per line in the format mlx-lm and most trainers read: `{"messages": [system, user, assistant]}`. The assistant's message is the JSON Ollama's structured output returns: `{"commandJson": "..."}`. The sets are split by workspace (80/10/10), so the test measures workspaces the model never saw. `test.meta.jsonl` adds what each test example is (action, language) for reports.
- **Size and cost.** Per workspace and language: one call to write the utterances, then one per utterance (`--per-language`, default 6). 300 workspaces × 4 languages × 7 calls is about 8,400 teacher calls.

`training-data/` is in `.gitignore`; the data never goes into the repository.
