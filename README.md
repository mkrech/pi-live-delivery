# pi-live-delivery

A pi extension: pi delivers a longer task as **runnable, tagged versions** within a **time
budget**. You watch, try out versions and type feedback into the window. Together with
[pier](https://github.com/July24/pier), subagents build independent parts in parallel in their own
worktrees, and a reviewer checks the versions before delivery.

Concept based on the [Qwen Live Delivery Plugin](https://github.com/QwenLM/Qwen-Live-Delivery-Plugin)
(Codex), rewritten for pi. No server, no dashboard: progress is shown by pier (`/todos`,
`/pier-tree`), the Herdr app and the status line `LD · medium · v2 · 12 Min übrig`.

The extension's messages, prompts and skill are written in German.

## Install

Requirements: Node ≥ 22, pi ≥ 1.5, git. For subagents: pier in a herdr-core terminal.

### From GitHub

pi clones the repo itself. Pinned to a release (recommended):

```sh
pi install git:github.com/mkrech/pi-live-delivery@v0.2.0
```

Always the latest `main`:

```sh
pi install git:github.com/mkrech/pi-live-delivery
```

| Variant | Command |
|---|---|
| Only for the current project (writes `.pi/settings.json`) | `pi install -l git:github.com/mkrech/pi-live-delivery@v0.2.0` |
| Try it once without installing | `pi -e git:github.com/mkrech/pi-live-delivery@v0.2.0` |
| Update | `pi update --extensions` (a pinned tag stays pinned; install the new tag to upgrade) |
| Check | `pi list`, then `/ld status` in pi shows `pi-live-delivery 0.2.0 (…)` |
| Uninstall | `pi remove git:github.com/mkrech/pi-live-delivery@v0.2.0` |

### From a local checkout

For development:

```sh
git clone https://github.com/mkrech/pi-live-delivery.git
cd pi-live-delivery
npm install --ignore-scripts      # only needed for tests/typecheck
pi install ./                      # registers the extension + skill
```

Uninstall: `pi remove <path>/pi-live-delivery`.

Instead of installing it for all projects you can load the local checkout per project with
`.pi/settings.json` (a project entry replaces a personal one):

```json
{ "packages": ["../path/to/pi-live-delivery"] }
```

## Usage

```text
/ld Todo CLI in Python with add, list, done 20m
```

| Command | Effect |
|---|---|
| `/ld <task> [20m]` | Start a run. Checks git (offers `git init` and an initial commit) |
| `/ld <task> 20m fast\|medium\|strong` | Mode: `fast` without reviewer, `medium` (default) one reviewer before the last version, `strong` a reviewer before every version |
| `/ld <task> 20m tdd` | Run in TDD mode: tests first (see below); combines with any mode, e.g. `strong tdd` |
| `/ld mode <mode>` | Switch the mode mid-run; the agent gets the new rule immediately |
| `/ld status` | Remaining budget, plan, versions, open feedback, loaded build of the extension (`pi-live-delivery 0.2.0 (0663bfa)`, `+` = uncommitted changes) |
| `/ld budget 30m` | Change the total budget |
| `/ld stop` | Request the wrap-up: last version, then `ld_done` |
| `/ld versions` | Delivered versions |
| `/ld versions 2` | Check out v2 as a worktree next to the repo (`<repo>-ld-v2`) and show the preview command |

A new run in the same repo **continues the numbering**: if tags `ld/v1`…`ld/vN` already exist, it
starts at v(N+1) and leaves the old tags untouched. A second run never collides with the first,
and `/ld versions <n>` also checks out versions from earlier runs (falling back to the repo tag).

Everything you type into the window during a run counts as **feedback**. It goes into the next
version and is marked as done on the next `ld_publish`. Bare "go on" messages (`weiter`,
`mach weiter`, `ok`, `go on`, …) only restart the agent and are not recorded as feedback.

## What the extension does

| Part | Behaviour |
|---|---|
| `ld_begin` | Record goal + version plan (also callable without `/ld`, then with `goal`/`budget`/`mode`/`tdd`); in TDD mode also `testCommand` |
| `ld_red` | TDD: commit the new test files as the red step (`ld: vN rot – …`). Only test files may be changed, the tests must fail |
| `ld_publish` | `git add -A`, commit `ld: vN – …`, annotated tag `ld/vN`, diffstat against the previous version. In TDD mode: needs the red step, runs the tests and only delivers when green; changed red tests only with `testChangeReason`, no red step only with `withoutTest` |
| `ld_status` | Status for the agent |
| `ld_done` | End the run with a conclusion |
| Keep going | Hook `agent_before_settle`: while budget remains, a continue message is sent |
| Wrap-up | Budget over or `/ld stop`: exactly one wrap-up message, then the run ends. If the agent keeps working past the budget, it is steered in after the next tool call. If there is no `ld_done` 3 min after the wrap-up message, live-delivery aborts the agent and closes the run (undelivered work stays uncommitted) |
| Prompt | During a run: goal, remaining budget, mode and working rules in the system prompt |
| State | Session entries (survives `/resume`), copy in `.ld/state.json` (never committed) |
| Lock | One run per working tree: `.ld/lock` (run, session, process, heartbeat). A second pi session in the same checkout cannot start a run, and `ld_publish` refuses when another run holds the lock. Stale locks (process gone or no heartbeat for 10 min) can be taken over by `/ld` after confirmation. To work in parallel, use a separate worktree |
| Loaded build | pi loads the extension only at startup. If the files changed since then, `/ld status` warns and `/ld` asks before starting. After changes, restart pi in **all** tabs |
| Session name | On start the session is named `LD · <goal>`, so `/resume` tells it apart from pier worker sessions (reviewer, builder) |

Guards for keeping going:

- no continue after an abort (Esc) or an error,
- no continue when another extension is already continuing (e.g. pier),
- no continue when the last answer ends with a **question to you**,
- after 2 continue rounds without any tool activity the loop pauses (notice in the UI); your next
  message restarts it,
- inside pier workers (`PI_HERDR_SUBAGENT=1`) the extension is completely passive.

## Which setup when

| Situation | Setup |
|---|---|
| Prototype, spike, throwaway code | `/ld <task> 20m fast` – no reviewer, no questions, many small versions |
| Normal work with real decisions to make | first an interview that writes requirement documents (see below), then `/ld <task> 20m medium` |
| Logic you must be able to rely on, many versions | interview, then `/ld <task> 30m strong` – a reviewer before every version |
| You want "tests first" provable in the git history | add `tdd`, e.g. `/ld <task> 20m medium tdd` – a test writer per version, `ld_red`, green before delivery |

What the test runs on the same task (a calculator CLI) showed:

| | fast | medium + tdd | interview + medium |
|---|---|---|---|
| Clarifying up front | – | – | 3 rounds, ~6 min, budget not running |
| Run time | 3 min | 18 min | 15 min |
| Questions during the run | 0 (model decides) | 6 | 0 (covered by the documents) |
| Tests | 7 | 67 | 86 |
| Decisions recorded | no | only in the chat | `GLOSSARY.md` + ADR with rationale |

Deciding up front pays off when there are real choices: the questions are asked together and in
dependency order instead of scattered across versions, the run is not interrupted, and the
answers stay in the repo for later runs and reviewers. After an interview TDD is optional – the
documents already define what must hold. This is based on a few runs with one model (DeepSeek
V4.1 Flash), so treat it as a tendency, not a measurement.

## Requirement documents

If the repo contains `SPEC.md`, `GLOSSARY.md` or `docs/adr/*.md`, live-delivery names them in the
kickoff, the system prompt and `/ld status`, and the skill treats them as requirements for plan,
build, tests and review: the agent only asks about what they leave open, and user feedback wins
over a document (which is then updated). Documents written during a run are picked up on the
next turn.

How the documents come about is up to you – by hand, or with an interview skill before the run,
for example Matt Pocock's `grill-with-docs` (not required):

```text
/skill:grill-with-docs Calculator as a Python CLI: arithmetic, brackets, percent, history – only clarify and document, do not build anything
/ld Calculator per GLOSSARY.md and docs/adr 20m medium
```

Say explicitly that the interview should only clarify and document. Otherwise the interviewing
agent may take your last "yes" as a go-ahead and start writing tests and code before the run –
that work would then end up in the run's initial commit. If it happens anyway, stop it (Esc),
remove everything except the documents, and start `/ld`.

## Modes

| Mode | Reviewer |
|---|---|
| `fast` | none – the agent tests itself and delivers |
| `medium` | **one per run**, before the `ld_publish` of the last version |
| `strong` | before **every** `ld_publish` from v2 on (optional for the first version) |

The mode is independent of TDD and can be switched mid-run with `/ld mode <mode>`.

## TDD mode

`/ld Calculator as a Python CLI 20m tdd` – for each version a test-writer subagent writes the
tests first (behaviour from the outside, side effects redirected). Ambiguities that change the
result come back as at most a few questions to you, in one round per version; details such as
wording or formatting are decided by the test writer as assumptions. The main agent calls
`ld_red` (only test files, tests red → separate commit), builds until green without changing the
tests, and delivers with `ld_publish` (which runs the tests). The git history shows
`ld: vN rot – …` first, then `ld: vN – …` for each version. Only one version at a time: the test
writer for the next version starts after the current one is delivered.

## Skill

`skills/live-delivery/SKILL.md` describes the way of working: minimal v1, each version build →
test → review (depending on the mode) → `ld_publish`, builder subagents from v2 with `isolate`,
at most 3 workers, the TDD flow with a test-writer template, and the wrap-up rules. Adjust it
without changing code.

## Development

```sh
npm test           # node --test (core logic, git against throwaway repos, extension with a mock pi)
npm run typecheck  # tsc against the pi types
```

| File | Content |
|---|---|
| `src/core.ts` | pure logic: state, budget, continue decision, modes, TDD, texts |
| `src/git.ts` | git: repo check, commit, tag, worktree, test run, red commit |
| `src/build-info.ts` | loaded build: version, commit, changes since pi started |
| `src/index.ts` | wiring with pi: command, tools, hooks |
| `ld-briefing.md` | background, decisions, open points (German) |

## Not included (on purpose)

Browser dashboard / herdr board, direct feedback routing to individual workers (goes through the
master with `subagent send`), tester skill `validate-version`, SQLite.

## License

MIT – see [LICENSE](LICENSE).
