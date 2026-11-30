# Changelog

What changed for the person using Dittoly, newest first. Entries that only move code around are left out.

Releases are made by hand from `main` (see CONTRIBUTING.md, "Releases"), and each GitHub release lists the pull
requests in it. This file is the readable summary, kept by hand.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0.0 a minor version can change behaviour:
read the entry before upgrading.

## Unreleased

- **Training data for a local command model** (`npm run training:commands`, [docs/training.md](docs/training.md)): a
  teacher model answers Dittoly's own phone/chat command prompt about made-up workspaces, in English, Punjabi and
  Hindi; only answers the server would accept are kept, as mlx-lm chat lines split by workspace. Training and
  export live in SudoDevStudio/dittoly-gemma.

- **The phone page as an app, with notifications.** Install it on the Home Screen and turn on notifications (Web
  Push): runs that finished or failed, sign-offs and forms waiting, teammates' requests. A sign-off comes with
  **Approve** (Android, desktop) or opens with Yes / No (iPhone). Encrypted to the phone and signed with the
  organization's key; sent only to the browsers' push services. A phone can also connect by typing a short code,
  which an iPhone's Home Screen app needs.

- **Prometheus metrics** at `127.0.0.1:9464/metrics`, on a port of their own that Caddy never serves: runs finished
  and waiting, the job queue, requests by route, AI tokens, sandboxes, and the process's health. Counts and timings
  only.

## 0.1.1 — 2026-11-29

- **Telegram and WhatsApp, set up by an admin and sending notifications.** An admin sets the organization's
  Telegram bot and WhatsApp number on the Admin page (keys stored encrypted, never shown again; no restart).
  Linked chats now get every notification, whatever started the run, and a sign-off or a teammate's request
  comes with a Yes that approves it. WhatsApp follows Meta's current API: v27.0, people known by their
  business-scoped user ID (for those with a username), and an approved template for notifications after the
  24-hour window.

- **Choose when a Flow runs.** Next to **Run now**, on the Run page and the Flow page, **Choose when…** offers: once
  at a date and time, once a bit later (in an hour, tonight, tomorrow, next Monday), on a repeat picked in words
  (every hour, day, weekday, week or month, or cron) with its next runs shown first, when something happens (a
  watch), or when another system calls it (a Flow URL). Schedules can now run once (`runAt`) and be removed.

- **Browser steps work on a server that runs in a container** (`compose.server.yml`): the browser's driver is copied
  where the host's Docker can mount it.

- **Releases are made only when a maintainer asks** (Actions → Release → Run workflow); merging never releases.

## 0.1.0 — 2026-11-26

The first numbered release. Everything described in the README and `docs/` is in it: modules, Flows and Super
Flows, approvals that freeze an exact version, per-member credentials and delegation, the two sandbox backends,
the audit chain and its streams, apps and app export, MCP, plans from a PDF, git sync, and the error-to-fix
workflow across nine language toolchains.

It has not been run against real Jira, GitLab or Slack accounts, or a real identity provider — see the status
note in [docs/README.md](docs/README.md). Treat it as a first release to try on your own server, not as something
to point at production unattended.

### Added

- **How a Flow or a module came to be what it is.** What a person asked for is kept with the artifact — their own
  words, what an approver decided, what the checks found, and, marked as such, what an AI suggested. A revision is
  given the original request and the constraints that still hold, so it cannot quietly drop them; an AI's own
  suggestion is never handed back as a rule. Entries are superseded or deleted, never rewritten, and each version
  records which ones it was drafted with.
- **What a team already answered.** Answers given while drafting ("which channel?", "which project?") are kept for
  the team and offered to the next draft instead of being asked again, scoped to the apps in play. An answer given
  in the current request wins, and a team can read and forget them on the Teams page.
- **A model per Flow, module, plan and member.** Whoever drafts can choose which AI writes what, falling back to the
  member's choice and then the organization's.
- **Links from a missing credential to the page that stores it**, with that page marking out the form it opened for
  and saying which app a Flow is waiting for.

### Changed

- **A failing AI command-line provider says what it said.** Its own last message and exit code are kept with the
  error and shown under Details, with anything shaped like a key, token or authorization header removed first.
- **Data an app or a webhook sends is treated as untrusted**, but only where it would decide a destination or
  something to execute — not for every value it touches.

### Security

- Prompt-injection containment now covers app data and webhook payloads, with the influence a value has at a step
  deciding whether a sign-off is required.
- **A server in two commands.** Each release is published as `ghcr.io/sudodevstudio/dittoly` for linux/amd64 and
  linux/arm64, with an SBOM and signed build provenance; `compose.server.yml` runs it in shared mode behind Caddy, which
  gets the HTTPS certificate for `DITTOLY_DOMAIN` by itself, with PostgreSQL and RabbitMQ unreachable from outside.
- **`npx dittoly run`** sets up and starts Dittoly on your own computer — packages, `.env` with a new key, the AI
  (the CLIs you are signed in to first; a key typed hidden), PostgreSQL and RabbitMQ in Docker, the build — and
  `--reset` starts over while keeping your account, teams, stored credentials and settings.
- **A website**, published from `site/` to GitHub Pages, and `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md` and issue
  templates for people who want to take part.
