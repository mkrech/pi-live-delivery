/**
 * pi-live-delivery: deliver a long task as runnable, tagged versions within a time budget.
 *
 * - `/ld <aufgabe> [20m]` starts a run (checks git), `/ld status|stop|budget|versions` steer it.
 * - Tools: ld_begin, ld_publish, ld_status, ld_done.
 * - `agent_before_settle` keeps the agent going while budget remains and asks for a wrap-up when it
 *   is over or /ld stop was requested. It never overrides another extension's continuation, an
 *   aborted run, or a turn that ended with a question to the user.
 * - State is persisted as session custom entries (survives /resume) and mirrored to .ld/state.json.
 * - One run per working tree: `.ld/lock` (run id, session, pid, heartbeat) keeps a second pi session
 *   in the same checkout from starting a run whose commits would pick up the other run's files.
 * - Inside pier worker terminals (PI_HERDR_SUBAGENT=1) the extension stays completely passive.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { Type } from 'typebox';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
  CONTINUE_MESSAGE, DEFAULT_BUDGET_MS, MODES, modeOf, type Mode, currentRed, WRAPUP_GRACE_MS, graceOver, checkLock, heldMessage, parseLock, STATE_ENTRY, STOP_MESSAGE, WRAPUP_MESSAGE, budgetOver, decideSettle, formatDuration, isActive,
  formatSpecDocs, isControlInput, lastAssistantText, pickSpecDocs, reviewRule, newRun, nextVersion, openFeedback, parseCommand, parseDuration, promptSection,
  remainingMs, stateFromEntries, statusText, wrapupMessage, type LockCheck, type RunLock, type RunState,
} from './core.ts';
import { EXTENSION_DIR, formatBuild, readBuildInfo, staleWarning } from './build-info.ts';
import { changedPaths, changedSince, checkRepo, commitAll, commitPaths, runTests, excludeStateDir, headCommit, initRepo, listVersionTags, publishVersion, worktreeFor, type ExecLike } from './git.ts';

const STATUS_KEY = 'live-delivery';

const HELP = [
  'Live-Delivery – Befehle:',
  '  /ld <aufgabe> [20m] [fast|medium|strong] [tdd]',
  '                        Lauf starten (Standard: 20 Min, medium). fast = ohne Reviewer,',
  '                        medium = ein Reviewer am Ende, strong = Reviewer vor jeder Version; tdd = Tests zuerst',
  '  /ld mode <fast|medium|strong>  Modus mitten im Lauf wechseln',
  '  /ld board            Übersicht aller Versionen in einem eigenen Fenster neben pi (herdr)',
  '  /ld status            Restbudget, Plan, Versionen, offenes Feedback',
  '  /ld budget 30m        Gesamtbudget ändern',
  '  /ld stop              Abschluss anfordern (letzte Version, dann ld_done)',
  '  /ld versions [n]      Versionen auflisten / v<n> als Worktree auschecken',
].join('\n');

const fsAdapter = {
  appendIfMissing(path: string, line: string) {
    const cur = existsSync(path) ? readFileSync(path, 'utf8') : '';
    if (cur.split('\n').includes(line)) return;
    appendFileSync(path, (cur && !cur.endsWith('\n') ? '\n' : '') + line + '\n');
  },
};

function text(t: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: 'text' as const, text: t }], details };
}

/** Test seams; pi calls the extension with `pi` only. */
export interface LiveDeliveryDeps {
  /** Process id written into the lock (tests simulate two pi processes in one). */
  pid?: number;
  /** Folder of the extension package, for the loaded-version check. */
  extensionDir?: string;
}

export default function liveDelivery(pi: ExtensionAPI, deps: LiveDeliveryDeps = {}): void {
  // Workers spawned by pier are delegated sub-tasks: they must not get their own run loop.
  if (process.env.PI_HERDR_SUBAGENT === '1') return;

  // What pi loaded now; compared with the files on disk when a run starts.
  const extensionDir = deps.extensionDir ?? EXTENSION_DIR;
  const loaded = readBuildInfo(extensionDir);

  let state: RunState | undefined;
  let root: string | undefined;
  let lastCtx: ExtensionContext | undefined;
  // Only tool calls count as activity. A user message or a run start resets the idle counter but
  // is not activity itself, so the guard pauses after exactly MAX_IDLE_CONTINUES empty continues.
  let activitySinceContinue = false;
  let idleContinues = 0;
  let ticker: ReturnType<typeof setInterval> | undefined;

  const exec: ExecLike = (command, args, options) => pi.exec(command, args, options);

  function now(): number {
    return Date.now();
  }

  function mirror(): void {
    if (!state) return;
    const base = root ?? lastCtx?.cwd;
    if (!base) return;
    try {
      const dir = join(base, '.ld');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'state.json'), JSON.stringify(state, null, 2) + '\n');
    } catch {
      /* the mirror is a convenience; session entries stay authoritative */
    }
  }

  /** Requirement documents in the repo root (SPEC.md, GLOSSARY.md, docs/adr/*.md). */
  function findSpecDocs(r: string | undefined): string[] {
    if (!r) return [];
    const found: string[] = [];
    try {
      for (const f of readdirSync(r)) found.push(f);
    } catch {
      return [];
    }
    try {
      for (const f of readdirSync(join(r, 'docs', 'adr'))) found.push(`docs/adr/${f}`);
    } catch {
      /* no ADRs */
    }
    return pickSpecDocs(found);
  }

  /** Refresh the list (docs may be written during a run, e.g. after grilling); true when it changed. */
  function refreshSpecDocs(): boolean {
    if (!isActive(state) || !root) return false;
    const docs = findSpecDocs(root);
    const before = (state.specDocs ?? []).join('\n');
    if (docs.join('\n') === before) return false;
    state.specDocs = docs.length ? docs : undefined;
    return true;
  }

  function persist(): void {
    if (!state) return;
    pi.appendEntry(STATE_ENTRY, state);
    // Never overwrite the mirror or lock of a run that took over this working tree.
    const c = root ? lockCheck(root, state.id) : undefined;
    if (c && (c.kind === 'held' || c.kind === 'stale')) return;
    mirror();
    heartbeat();
  }

  // ── run lock ───────────────────────────────────────────────────────────────

  const host = hostname();
  const pid = deps.pid ?? process.pid;

  function sessionId(ctx: ExtensionContext | undefined = lastCtx): string | undefined {
    try {
      return ctx?.sessionManager.getSessionId?.();
    } catch {
      return undefined;
    }
  }

  function lockFile(r: string): string {
    return join(r, '.ld', 'lock');
  }

  function readLock(r: string): RunLock | undefined {
    try {
      return parseLock(readFileSync(lockFile(r), 'utf8'));
    } catch {
      return undefined;
    }
  }

  function pidAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'EPERM';
    }
  }

  function lockCheck(r: string, runId?: string): LockCheck {
    return checkLock(readLock(r), { runId, sessionId: sessionId(), pid, host }, now(), pidAlive);
  }

  function writeLock(r: string, s: RunState): void {
    try {
      mkdirSync(join(r, '.ld'), { recursive: true });
      const prev = readLock(r);
      const lock: RunLock = {
        runId: s.id, sessionId: sessionId(), pid, host, goal: s.goal,
        startedAt: prev?.runId === s.id ? prev.startedAt : now(), heartbeat: now(),
      };
      writeFileSync(lockFile(r), JSON.stringify(lock, null, 2) + '\n');
    } catch {
      /* without a writable .ld/ there is no lock; publishing still works */
    }
  }

  function releaseLock(r: string | undefined, runId: string): void {
    if (!r || readLock(r)?.runId !== runId) return;
    try {
      rmSync(lockFile(r), { force: true });
    } catch {
      /* a leftover lock turns stale on its own */
    }
  }

  /** Refresh this run's lock (also after /resume in a new pi process); never touches another run's lock. */
  function heartbeat(): void {
    if (!isActive(state) || !root) return;
    const c = lockCheck(root, state.id);
    if (c.kind === 'own' || c.kind === 'free') writeLock(root, state);
  }

  function updateStatus(ctx: ExtensionContext | undefined = lastCtx): void {
    if (!ctx?.hasUI) return;
    try {
      if (isActive(state)) {
        const v = state.versions.length ? `v${state.versions.at(-1)!.n}` : 'noch keine Version';
        const rest = remainingMs(state, now());
        const budget = rest > 0 ? `${formatDuration(rest)} übrig` : 'Budget um';
        const mode = `${modeOf(state)}${state.tdd ? '+tdd' : ''}`;
        ctx.ui.setStatus(STATUS_KEY, `LD · ${mode} · ${v} · ${budget}${state.stopRequested ? ' · Stopp' : ''}`);
      } else {
        ctx.ui.setStatus(STATUS_KEY, undefined);
      }
    } catch {
      /* status line is optional */
    }

  }

  /**
   * Budget over while the agent is still working: steer the wrap-up into the running agent once.
   * agent_before_settle only fires when the agent stops by itself, so without this a model that
   * keeps working would run past the budget. While idle (e.g. waiting for the user) nothing is
   * sent; the next settle then sends the wrap-up as usual.
   */
  function enforceBudget(ctx: ExtensionContext | undefined = lastCtx): void {
    if (!isActive(state) || state.wrapupSent || !budgetOver(state, now())) return;
    try {
      if (!ctx || ctx.isIdle()) return;
    } catch {
      return;
    }
    markWrapup();
    persist();
    updateStatus(ctx);
    pi.sendMessage({ customType: WRAPUP_MESSAGE, content: wrapupMessage(state, now()), display: true }, { deliverAs: 'steer' });
  }

  function markWrapup(): void {
    if (!state) return;
    state.wrapupSent = true;
    state.wrapupAt ??= now();
  }

  /**
   * The wrap-up was sent and the agent still has not called ld_done after the grace period
   * (e.g. it keeps debugging an unfinished version): close the run and abort the agent.
   */
  function enforceGrace(ctx: ExtensionContext | undefined = lastCtx): void {
    if (!graceOver(state, now())) return;
    let busy = false;
    try {
      busy = !!ctx && !ctx.isIdle();
    } catch {
      /* treat as idle */
    }
    const n = state!.versions.length;
    endRun(`abgebrochen: ${formatDuration(WRAPUP_GRACE_MS)} nach der Abschluss-Nachricht noch kein ld_done`);
    if (busy) {
      try {
        ctx!.abort();
      } catch {
        /* the run is closed either way */
      }
    }
    if (ctx?.hasUI) {
      ctx.ui.notify(
        `live-delivery: Lauf nach der Nachfrist abgebrochen. ${n} Version(en) geliefert; nicht Geliefertes liegt unkommittet im Arbeitsstand. `
        + 'Laufende Subagents ggf. selbst beenden.',
        'warning',
      );
    }
  }

  function startTicker(): void {
    if (ticker) return;
    ticker = setInterval(() => {
      updateStatus();
      heartbeat();
      enforceBudget();
      enforceGrace();
    }, 30_000);
    ticker.unref?.();
  }

  function stopTicker(): void {
    if (ticker) clearInterval(ticker);
    ticker = undefined;
  }

  function rebuild(ctx: ExtensionContext): void {
    lastCtx = ctx;
    try {
      state = stateFromEntries(ctx.sessionManager.getBranch());
    } catch {
      state = undefined;
    }
    activitySinceContinue = false;
    idleContinues = 0;
    if (isActive(state)) {
      startTicker();
      void ensureRoot(ctx.cwd).then(() => heartbeat(), () => undefined);
    }
    updateStatus(ctx);
  }

  async function ensureRoot(cwd: string): Promise<string | undefined> {
    const r = await checkRepo(exec, cwd);
    if (r.isRepo && r.root) {
      root = r.root;
      await excludeStateDir(exec, r.root, fsAdapter);
    }
    return r.root;
  }

  /** Name the session after the run, so /resume shows it apart from pier worker sessions. */
  function nameSession(goal: string): void {
    const short = goal.length > 60 ? `${goal.slice(0, 59).trimEnd()}…` : goal;
    try {
      pi.setSessionName?.(`LD · ${short}`);
    } catch {
      /* naming is a convenience */
    }
  }

  /**
   * Open the run board (bin/ld-status.ts --watch) in its own pane next to pi:
   * herdr-core via `hc run` in the same app tab, classic herdr via `herdr pane split`,
   * otherwise return the command to run by hand.
   */
  async function openBoard(ctx: ExtensionContext): Promise<{ ok: boolean; message: string }> {
    const r = root ?? (await ensureRoot(ctx.cwd)) ?? ctx.cwd;
    const script = join(extensionDir, 'bin', 'ld-status.ts');
    const argv = ['node', script, '--watch', r];
    const manual = `Im Terminal neben pi: ${argv.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`;
    const hcId = process.env.HC_TERMINAL_ID;
    if (hcId) {
      const labels: string[] = [];
      const self = await exec('hc', ['get', hcId, '--json'], { cwd: r, timeout: 10_000 });
      try {
        const l = (JSON.parse(self.stdout) as { labels?: Record<string, string> }).labels ?? {};
        for (const k of ['herdr.space', 'herdr.tab']) if (l[k]) labels.push('--label', `${k}=${l[k]}`);
      } catch {
        /* no placement: core still starts it, the app lists it under pi */
      }
      const name = `ld-board-${hcId.replace(/[^a-z0-9]/gi, '').toLowerCase()}`.slice(0, 32);
      const run = await exec('hc', ['run', '--bg', '--name', name, '--no-notify', '--cwd', r, ...labels, '--', ...argv], { cwd: r, timeout: 15_000 });
      if (run.code === 0) return { ok: true, message: `Übersicht geöffnet (herdr-core-Terminal ${name}). Schließen: Strg+C im Fenster.` };
      const why = (run.stderr || run.stdout).trim().split('\n')[0];
      if (/name|exists|taken|unique/i.test(why)) return { ok: true, message: `Die Übersicht ist schon offen (${name}).` };
      return { ok: false, message: `hc run fehlgeschlagen${why ? `: ${why}` : ''}. ${manual}` };
    }
    if (process.env.HERDR_ENV === '1') {
      const split = await exec('herdr', ['pane', 'split', '--current', '--direction', 'right', '--ratio', '0.3', '--cwd', r], { cwd: r, timeout: 15_000 });
      const out = `${split.stdout}\n${split.stderr}`;
      let pane: string | undefined;
      try {
        const j = JSON.parse(split.stdout) as Record<string, unknown>;
        pane = String(j.pane_id ?? j.id ?? (j.pane as Record<string, unknown> | undefined)?.id ?? '') || undefined;
      } catch {
        pane = /\b(?:pane[_ -]?id|id)\W+([\w:.-]+)/i.exec(out)?.[1] ?? out.trim().split(/\s+/).pop();
      }
      if (split.code === 0 && pane) {
        const run = await exec('herdr', ['pane', 'run', pane, ...argv], { cwd: r, timeout: 15_000 });
        if (run.code === 0) return { ok: true, message: 'Übersicht rechts neben pi geöffnet.' };
      }
      return { ok: false, message: `herdr konnte kein Fenster öffnen. ${manual}` };
    }
    return { ok: false, message: `Weder herdr-core noch herdr erkannt. ${manual}` };
  }

  function endRun(fazit: string | undefined): void {
    if (!state) return;
    state.done = true;
    state.fazit = fazit;
    state.endedAt = now();
    persist();
    releaseLock(root, state.id);
    stopTicker();
    updateStatus();
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────

  pi.on('session_start', (_event, ctx) => rebuild(ctx));
  pi.on('session_tree', (_event, ctx) => rebuild(ctx));
  pi.on('session_shutdown', () => stopTicker());

  pi.on('before_agent_start', (event, ctx) => {
    lastCtx = ctx;
    updateStatus(ctx);
    if (!isActive(state)) return;
    if (refreshSpecDocs()) persist();
    return { systemPrompt: `${event.systemPrompt}\n\n${promptSection(state, now())}` };
  });

  pi.on('input', (event, ctx) => {
    lastCtx = ctx;
    if (!isActive(state) || event.source !== 'interactive') return { action: 'continue' };
    const t = event.text.trim();
    if (!t || t.startsWith('/')) return { action: 'continue' };
    idleContinues = 0;
    activitySinceContinue = false;
    // "weiter" & co. restart the loop but are not feedback for the next version.
    if (isControlInput(t)) return { action: 'continue' };
    state.feedback.push({ at: now(), text: t });
    persist();
    updateStatus(ctx);
    return { action: 'continue' };
  });

  pi.on('tool_execution_end', (_event, ctx) => {
    lastCtx = ctx;
    activitySinceContinue = true;
    enforceBudget(ctx);
    enforceGrace(ctx);
  });

  pi.on('agent_before_settle', (event, ctx) => {
    lastCtx = ctx;
    const decision = decideSettle({
      state,
      now: now(),
      outcome: event.outcome,
      alreadyContinuing: event.continue === true,
      activitySinceContinue,
      idleContinues,
      lastAssistantText: lastAssistantText(event.context?.llmMessages ?? event.context?.contextMessages),
    });
    if (decision.action === 'none') return;
    if (decision.action === 'pause') {
      if (ctx.hasUI) ctx.ui.notify('live-delivery: Auto-Weiter pausiert – keine Tool-Aktivität mehr. Schreib eine Nachricht, um weiterzumachen, oder /ld stop.', 'warning');
      return;
    }
    if (decision.action === 'wrapup') markWrapup();
    idleContinues = activitySinceContinue ? 0 : idleContinues + 1;
    activitySinceContinue = false;
    updateStatus(ctx);
    mirror();
    return {
      entries: [
        ...event.entries,
        ...(state ? [{ type: 'custom' as const, customType: STATE_ENTRY, data: structuredClone(state) }] : []),
        { type: 'custom_message' as const, customType: CONTINUE_MESSAGE, content: decision.message, display: true },
      ],
      continue: true,
    };
  });

  pi.on('agent_settled', (_event, ctx) => {
    lastCtx = ctx;
    // The wrap-up turn ran and the agent stopped without ld_done: close the run anyway.
    if (isActive(state) && state.wrapupSent) {
      endRun(state.fazit ?? 'automatisch beendet (Budget/Stopp)');
      if (ctx.hasUI) ctx.ui.notify(`live-delivery: Lauf beendet. ${state?.versions.length ?? 0} Version(en) geliefert.`, 'info');
      return;
    }
    updateStatus(ctx);
  });

  // ── tools ──────────────────────────────────────────────────────────────────

  pi.registerTool({
    name: 'ld_begin',
    label: 'Live-Delivery: Plan',
    description:
      'Start or re-plan a live-delivery run: record the goal and the version plan (v1 smallest runnable slice first). '
      + 'If /ld already started a run, call it with the plan only. Re-call it whenever the plan changes, '
      + 'and pass an updated goal when user feedback changes or contradicts the goal (reviewers check against it).',
    promptSnippet: 'ld_begin: record goal and version plan of a live-delivery run',
    parameters: Type.Object({
      plan: Type.Array(Type.String(), { description: 'Planned versions in order, one short line each ("v1: …")' }),
      goal: Type.Optional(Type.String({ description: 'Overall goal; required if no run is active' })),
      budget: Type.Optional(Type.String({ description: 'Time budget like "20m" or "1h" (only for a new run)' })),
      testCommand: Type.Optional(Type.String({ description: 'Shell command that runs all tests, exit code 0 = green (e.g. "python3 -m pytest -q"). Required in TDD mode.' })),
      tdd: Type.Optional(Type.Boolean({ description: 'Test-first mode for a new run started without /ld (with /ld: "/ld <aufgabe> 20m tdd")' })),
      mode: Type.Optional(Type.Union([Type.Literal('fast'), Type.Literal('medium'), Type.Literal('strong')], { description: 'Review depth for a new run started without /ld: fast = no reviewer, medium = one reviewer at the end (default), strong = reviewer for every version' })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      lastCtx = ctx;
      let highestExisting = 0;
      let lockNote = '';
      if (!isActive(state)) {
        if (!params.goal) throw new Error('Kein aktiver Lauf: gib goal an (oder der Nutzer startet mit /ld).');
        const ms = params.budget ? parseDuration(params.budget) : DEFAULT_BUDGET_MS;
        if (!ms) throw new Error(`Budget "${params.budget}" nicht lesbar (Beispiele: 20m, 1h30m).`);
        const r0 = await ensureRoot(ctx.cwd);
        if (r0) {
          const lc = lockCheck(r0);
          if (lc.kind === 'held') throw new Error(heldMessage(lc.lock, now()));
          if (lc.kind === 'stale') lockNote = `\nHinweis: verwaiste Sperre eines früheren Laufs ("${lc.lock.goal}") übernommen – ${lc.reason}.`;
        }
        const used = r0 ? await listVersionTags(exec, r0) : [];
        highestExisting = used.length ? Math.max(...used) : 0;
        const base = r0 ? await headCommit(exec, r0) : undefined;
        const stale = staleWarning(loaded, extensionDir);
        if (stale) lockNote += `\nHinweis für den Nutzer: ${stale}`;
        state = newRun(params.goal, ms, now(), params.plan, highestExisting + 1, base, params.tdd === true, (params.mode as Mode | undefined) ?? undefined);
        nameSession(state.goal);
        const docs0 = findSpecDocs(r0);
        if (docs0.length) state.specDocs = docs0;
        if (r0) writeLock(r0, state);
        startTicker();
      } else {
        state.plan = params.plan;
        if (params.goal) {
          state.goal = params.goal.trim();
          nameSession(state.goal);
        }
      }
      if (params.testCommand?.trim()) state.testCommand = params.testCommand.trim();
      const r = root ?? (await ensureRoot(ctx.cwd));
      persist();
      updateStatus(ctx);
      const docsNote = state.specDocs?.length ? `\nAnforderungen im Repo: ${formatSpecDocs(state.specDocs)} – sie gelten für Plan, Bau, Tests und Review.` : '';
      const tddNote = state.tdd
        ? state.testCommand
          ? `\nTDD an, Tests: \`${state.testCommand}\`. Nächster Schritt: Test-Schreiber für v${nextVersion(state)}, dann ld_red.`
          : '\nTDD an, aber noch kein testCommand: ruf ld_begin mit testCommand auf, bevor du ld_red nutzt.'
        : '';
      const gitNote = r ? '' : '\nWARNUNG: kein git-Repo. ld_publish braucht git – frag den Nutzer, ob du `git init` und einen ersten Commit machen sollst.';
      const numbering = highestExisting > 0
        ? `\nDas Repo hat schon Versionen bis v${highestExisting}; dieser Lauf startet bei v${state.firstVersion}, alte Tags bleiben unangetastet.`
        : '';
      return text(`Plan gespeichert (${state.plan.length} Versionen). Restbudget ${formatDuration(remainingMs(state, now()))}. Nächste: v${nextVersion(state)}.${numbering}${docsNote}${tddNote}${lockNote}${gitNote}`, { plan: state.plan });
    },
  });

  pi.registerTool({
    name: 'ld_red',
    label: 'Live-Delivery: Tests rot',
    description:
      'TDD mode: record the red step of the next version. Call it after the new tests are written and before any '
      + 'implementation: only the listed test files may be changed, and the test command must FAIL. The tests are then '
      + 'committed on their own ("ld: v<n> rot"). Afterwards build until green and deliver with ld_publish.',
    promptSnippet: 'ld_red: commit the new failing tests of the next version (TDD)',
    parameters: Type.Object({
      files: Type.Array(Type.String(), { description: 'New or changed test files, relative to the repo root (a folder ending in "/" covers its files)' }),
      summary: Type.Optional(Type.String({ description: 'One line: what these tests require' })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      lastCtx = ctx;
      if (!isActive(state)) throw new Error('Kein aktiver Live-Delivery-Lauf.');
      if (!state.tdd) throw new Error('ld_red gibt es nur im TDD-Modus (/ld <aufgabe> 20m tdd).');
      if (!state.testCommand) throw new Error('Kein testCommand: erst ld_begin mit testCommand aufrufen.');
      const r = root ?? (await ensureRoot(ctx.cwd));
      if (!r) throw new Error('Kein git-Repo.');
      const lc = lockCheck(r, state.id);
      if (lc.kind === 'held' || lc.kind === 'stale') throw new Error(`Die Sperre gehört einem anderen Lauf ("${lc.lock.goal}"). Frag den Nutzer.`);
      const n = nextVersion(state);
      const already = currentRed(state);
      if (already) throw new Error(`v${n} ist schon rot (${already.commit.slice(0, 7)}). Jetzt bauen bis grün, dann ld_publish.`);
      const files = params.files.map((f) => f.trim().replace(/^\.\//, '')).filter(Boolean);
      if (files.length === 0) throw new Error('Gib die Testdateien an (files).');
      const covers = (p: string) => files.some((f) => p === f || (f.endsWith('/') && p.startsWith(f)));
      const junk = (p: string) => /(^|\/)(__pycache__|\.pytest_cache|node_modules)\/|\.pyc$|(^|\/)\.DS_Store$/.test(p);
      const changed = (await changedPaths(exec, r)).filter((p) => !junk(p));
      const outside = changed.filter((p) => !covers(p));
      if (outside.length) {
        throw new Error(`Rot-Schritt nur mit Testdateien: außerdem geändert sind ${outside.join(', ')}. Erst Tests, dann Code – diese Änderungen zurücknehmen oder als Testdateien angeben.`);
      }
      const inTests = changed.filter(covers);
      if (inTests.length === 0) throw new Error(`Keine Änderungen in ${files.join(', ')} – der Test-Schreiber hat für v${n} noch nichts geschrieben.`);
      const t = await runTests(exec, r, state.testCommand);
      if (t.green) {
        throw new Error(`Die Tests sind schon grün – sie verlangen nichts Neues für v${n}. Tests schärfen, bis sie das Fehlende prüfen.\n${t.tail}`);
      }
      const c = await commitPaths(exec, r, inTests, `ld: v${n} rot – ${params.summary?.trim() || 'Tests'}`);
      if (c.error) throw new Error(`Rot-Commit fehlgeschlagen: ${c.error}`);
      state.red = { version: n, commit: c.commit!, files: inTests, at: now() };
      persist();
      updateStatus(ctx);
      return text(
        `v${n} rot: ${inTests.length} Testdatei(en) committet (${c.commit!.slice(0, 7)}). Jetzt bauen bis grün, ohne diese Dateien zu ändern; dann ld_publish.\n${t.tail}`,
        { version: n, commit: c.commit, files: inTests },
      );
    },
  });

  pi.registerTool({
    name: 'ld_publish',
    label: 'Live-Delivery: Version liefern',
    description:
      'Deliver the current working state as the next version: commits all changes and creates the git tag ld/v<n>. '
      + 'Only call it when this state runs and was checked (tests, review). Open user feedback is marked as included. '
      + 'In TDD mode it needs the red step (ld_red) of this version, runs the test command and only delivers when green.',
    promptSnippet: 'ld_publish: commit + tag the next runnable version',
    parameters: Type.Object({
      summary: Type.String({ description: 'One line: what this version can do / what changed' }),
      preview: Type.Optional(Type.String({ description: 'Command to run or open this version, e.g. "python todo.py --help" or "npm run dev"' })),
      withoutTest: Type.Optional(Type.String({ description: 'TDD: deliver without a red step, with the reason (e.g. "nur Darstellung")' })),
      testChangeReason: Type.Optional(Type.String({ description: 'TDD: why the red tests had to be changed (otherwise changed tests block delivery)' })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      lastCtx = ctx;
      if (!isActive(state)) throw new Error('Kein aktiver Live-Delivery-Lauf (starten mit /ld oder ld_begin).');
      const r = root ?? (await ensureRoot(ctx.cwd));
      if (!r) throw new Error('Kein git-Repo – ld_publish braucht git. Frag den Nutzer nach `git init`.');
      const lc = lockCheck(r, state.id);
      if (lc.kind === 'held' || lc.kind === 'stale') {
        throw new Error(
          `Nicht geliefert: die Sperre in diesem Repo gehört inzwischen einem anderen Lauf ("${lc.lock.goal}", Session ${lc.lock.sessionId ?? 'unbekannt'}). `
          + 'Ein Commit jetzt würde dessen Dateien mitnehmen. Hör auf und frag den Nutzer, wie es weitergehen soll.',
        );
      }
      const n = nextVersion(state);
      let summary = params.summary.trim();
      let testNote = '';
      const red = currentRed(state);
      const withoutTest = params.withoutTest?.trim() || undefined;
      if (state.tdd) {
        if (!state.testCommand) throw new Error('TDD: kein testCommand – erst ld_begin mit testCommand.');
        if (!red && !withoutTest) {
          throw new Error(`TDD: für v${n} fehlt der Rot-Schritt. Erst Tests schreiben (Test-Schreiber), ld_red, dann bauen. Reine Darstellung ohne sinnvollen Test: withoutTest: "<Grund>".`);
        }
        if (red) {
          const touched = await changedSince(exec, r, red.commit, red.files);
          if (touched.length && !params.testChangeReason?.trim()) {
            throw new Error(`TDD: die roten Tests wurden geändert (${touched.join(', ')}). Ändere den Code, nicht die Tests – oder gib testChangeReason an und sag es dem Nutzer.`);
          }
          if (touched.length) summary += ` (Tests geändert: ${params.testChangeReason!.trim()})`;
        }
        const t = await runTests(exec, r, state.testCommand);
        if (!t.green) throw new Error(`TDD: Tests nicht grün – v${n} wird nicht geliefert.\n${t.tail}`);
        if (withoutTest && !red) summary += ` (ohne Test: ${withoutTest})`;
        testNote = ` Tests grün: ${t.tail.split('\n').filter(Boolean).at(-1) ?? 'ok'}.`;
      }
      // Diff against the previous version of this run, else against where the run started.
      const base = state.versions.at(-1)?.tag ?? state.baseCommit;
      const res = await publishVersion(exec, r, n, summary, base);
      if (!res.ok) throw new Error(`Veröffentlichen fehlgeschlagen: ${res.error}`);
      const open = openFeedback(state);
      for (const f of open) f.version = n;
      state.versions.push({
        n, tag: res.tag!, summary, commit: res.commit!, at: now(),
        preview: params.preview?.trim() || undefined, diffstat: res.diffstat, feedbackIncluded: open.length,
        ...(red ? { redCommit: red.commit } : {}), ...(state.tdd && !red && withoutTest ? { withoutTest } : {}),
      });
      state.red = undefined;
      persist();
      updateStatus(ctx);
      const rest = remainingMs(state, now());
      return text(
        `v${n} geliefert: ${res.tag} (${res.commit!.slice(0, 7)}${res.committed ? '' : ', ohne neue Änderungen'}). ${res.diffstat}.${testNote}`
        + `${open.length ? ` ${open.length} Feedback als erledigt markiert.` : ''}`
        + ` Restbudget ${formatDuration(rest)}.`
        + (rest > 0 && !state.stopRequested ? ' Plane jetzt die nächste Version.' : ' Rufe jetzt ld_done auf.'),
        { version: n, tag: res.tag, commit: res.commit },
      );
    },
  });

  pi.registerTool({
    name: 'ld_status',
    label: 'Live-Delivery: Status',
    description: 'Show the live-delivery run: remaining budget, plan, delivered versions and open user feedback.',
    promptSnippet: 'ld_status: remaining budget, versions, open feedback',
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      lastCtx = ctx;
      return text(statusText(state, now()));
    },
  });

  pi.registerTool({
    name: 'ld_done',
    label: 'Live-Delivery: Abschluss',
    description:
      'Finish the live-delivery run (goal reached, budget over, or stop requested). Give a short conclusion. '
      + 'Before calling it, reconcile the todo list (todo_write, if available): mark delivered versions completed '
      + 'and remove or abandon planned versions that were not built, so no open todos remain.',
    promptSnippet: 'ld_done: finish the live-delivery run',
    parameters: Type.Object({
      fazit: Type.String({ description: 'What was delivered, what is open, how to run the last version' }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      lastCtx = ctx;
      if (!isActive(state)) throw new Error('Kein aktiver Live-Delivery-Lauf.');
      const s = state;
      endRun(params.fazit.trim());
      return text(`Lauf beendet nach ${formatDuration(now() - s.startedAt)} mit ${s.versions.length} Version(en).`);
    },
  });

  // ── command ────────────────────────────────────────────────────────────────

  pi.registerCommand('ld', {
    description: 'Live-Delivery: /ld <aufgabe> [20m] | status | stop | budget <dauer> | versions [n] | mode <fast|medium|strong> | board',
    getArgumentCompletions: (prefix) =>
      ['status', 'stop', 'budget ', 'versions', 'board', 'mode fast', 'mode medium', 'mode strong', 'help']
        .filter((c) => c.startsWith(prefix))
        .map((c) => ({ value: c, label: c.trim() })),
    async handler(args, ctx) {
      lastCtx = ctx;
      const say = (msg: string, level: 'info' | 'warning' | 'error' = 'info') => {
        if (ctx.hasUI) ctx.ui.notify(msg, level);
        else console.log(msg);
      };
      const cmd = parseCommand(args);

      const stale = staleWarning(loaded, extensionDir);
      const build = `${formatBuild(loaded)}${stale ? `\n⚠ ${stale}` : ''}`;
      if (cmd.kind === 'help') return say(`${HELP}\n\n${build}`);
      if (cmd.kind === 'status') return say(`${statusText(state, now())}\n\n${build}`, stale ? 'warning' : 'info');

      if (cmd.kind === 'board') {
        const b = await openBoard(ctx);
        return say(b.message, b.ok ? 'info' : 'warning');
      }

      if (cmd.kind === 'mode') {
        if (!cmd.mode) return say(`Modus "${cmd.raw}" gibt es nicht. Möglich: ${MODES.join(', ')}.${state ? ` Aktuell: ${modeOf(state)}.` : ''}`, cmd.raw ? 'error' : 'info');
        if (!isActive(state)) return say('Kein aktiver Lauf. Den Modus gibst du beim Start mit: /ld <aufgabe> 20m strong', 'warning');
        state.mode = cmd.mode;
        persist();
        updateStatus(ctx);
        const message = { customType: CONTINUE_MESSAGE, content: `[live-delivery] Der Nutzer hat den Modus auf ${cmd.mode} gestellt. Ab jetzt: ${reviewRule(cmd.mode)}`, display: true };
        if (ctx.isIdle()) pi.sendMessage(message, { triggerTurn: false });
        else pi.sendMessage(message, { deliverAs: 'steer' });
        return say(`Modus jetzt ${cmd.mode}.`);
      }

      if (cmd.kind === 'budget') {
        if (!isActive(state)) return say('Kein aktiver Lauf.', 'warning');
        if (!cmd.ms) return say(`Budget "${cmd.raw}" nicht lesbar (Beispiele: 20m, 1h30m).`, 'error');
        state.budgetMs = cmd.ms;
        if (remainingMs(state, now()) > 0 && !state.stopRequested) {
          state.wrapupSent = false;
          state.wrapupAt = undefined;
        }
        persist();
        updateStatus(ctx);
        return say(`Budget jetzt ${formatDuration(cmd.ms)}, übrig ${formatDuration(remainingMs(state, now()))}.`);
      }

      if (cmd.kind === 'stop') {
        if (!isActive(state)) return say('Kein aktiver Lauf.', 'warning');
        state.stopRequested = true;
        markWrapup();
        persist();
        updateStatus(ctx);
        const message = { customType: STOP_MESSAGE, content: wrapupMessage(state, now()), display: true };
        if (ctx.isIdle()) pi.sendMessage(message, { triggerTurn: true });
        else pi.sendMessage(message, { deliverAs: 'steer' });
        return say('Stopp angefordert: der Agent schließt mit einer letzten Version ab.');
      }

      if (cmd.kind === 'versions') {
        const r = root ?? (await ensureRoot(ctx.cwd));
        const tags = r ? await listVersionTags(exec, r) : [];
        const runVersions = state?.versions ?? [];
        const known = new Set(runVersions.map((v) => v.n));
        const earlier = tags.filter((n) => !known.has(n));

        if (cmd.n === undefined) {
          if (runVersions.length === 0 && earlier.length === 0) return say('Noch keine Versionen geliefert.');
          const lines = runVersions.map((v) => `v${v.n}  ${v.tag}  ${v.commit.slice(0, 7)}  ${v.summary}${v.diffstat ? `  (${v.diffstat})` : ''}`);
          const older = earlier.length ? `\n\nAus früheren Läufen im Repo: ${earlier.map((n) => `v${n}`).join(', ')}` : '';
          return say(`Versionen:\n${lines.join('\n')}${older}\n\nAuschecken zum Ansehen: /ld versions <n>`);
        }

        const v = runVersions.find((x) => x.n === cmd.n);
        if (!v) {
          if (!r) return say('Kein git-Repo.', 'error');
          if (!earlier.includes(cmd.n)) return say(`v${cmd.n} gibt es nicht.`, 'error');
          // Version of an earlier run in this repo: only its tag is known here.
          const wt = await worktreeFor(exec, r, cmd.n);
          if (wt.error) return say(wt.error, 'error');
          return say(`v${cmd.n} (aus einem früheren Lauf) liegt in:\n  ${wt.path}\nAufräumen: git worktree remove ${wt.path}`);
        }
        if (!r) return say('Kein git-Repo.', 'error');
        const wt = await worktreeFor(exec, r, v.n);
        if (wt.error) return say(wt.error, 'error');
        return say(`v${v.n} liegt in:\n  ${wt.path}${v.preview ? `\nVorschau: cd ${wt.path} && ${v.preview}` : ''}\nAufräumen: git worktree remove ${wt.path}`);
      }

      // start
      if (!cmd.goal) return say(`${HELP}\n\n${build}`);
      if (stale) {
        if (ctx.hasUI) {
          const ok = await ctx.ui.confirm('Alter Stand geladen', `${stale}\n\nTrotzdem mit dem geladenen Stand starten?`);
          if (!ok) return say('Abgebrochen. pi neu starten, dann /ld erneut.', 'warning');
        } else {
          say(stale, 'warning');
        }
      }
      if (isActive(state)) {
        const replace = ctx.hasUI && (await ctx.ui.confirm('Live-Delivery', `Es läuft schon: "${state.goal}". Beenden und neu starten?`));
        if (!replace) return say('Abgebrochen – der laufende Lauf bleibt.', 'warning');
        endRun('ersetzt durch neuen Lauf');
      }

      let repo = await checkRepo(exec, ctx.cwd);
      if (!repo.isRepo) {
        const ok = ctx.hasUI && (await ctx.ui.confirm('Live-Delivery braucht git', `${ctx.cwd} ist kein git-Repo. Jetzt "git init" ausführen?`));
        if (!ok) return say('Abgebrochen: ohne git keine Versionen und keine Worktrees.', 'warning');
        const err = await initRepo(exec, ctx.cwd);
        if (err) return say(err, 'error');
        repo = await checkRepo(exec, ctx.cwd);
      }
      const r = repo.root!;
      await ensureRoot(r);
      // Check the lock before anything is committed: the base commit would take the other run's files.
      const lc = lockCheck(r);
      if (lc.kind === 'held') return say(heldMessage(lc.lock, now()), 'error');
      if (lc.kind === 'stale') {
        const ok = ctx.hasUI && (await ctx.ui.confirm('Verwaiste Sperre', `Im Repo liegt die Sperre eines anderen Laufs ("${lc.lock.goal}"), aber ${lc.reason}. Sperre übernehmen und neu starten?`));
        if (!ok) return say('Abgebrochen – die Sperre bleibt. Löschen von Hand: rm .ld/lock', 'warning');
      }
      if (!repo.hasHead || repo.dirty) {
        const why = repo.hasHead ? 'Es gibt nicht committete Änderungen (Worker in Worktrees sehen sie nicht).' : 'Es gibt noch keinen Commit (Worktrees brauchen einen).';
        const ok = ctx.hasUI && (await ctx.ui.confirm('Ausgangsstand committen?', `${why} Jetzt alles als "ld: Ausgangsstand" committen?`));
        if (ok) {
          const c = await commitAll(exec, r, 'ld: Ausgangsstand');
          if (c.error) return say(`Commit fehlgeschlagen: ${c.error}`, 'error');
          if (!c.committed && !repo.hasHead) {
            // empty folder: create an empty root commit so worktrees have a base
            const e = await exec('git', ['commit', '-q', '--allow-empty', '-m', 'ld: Ausgangsstand'], { cwd: r });
            if (e.code !== 0) return say(`Commit fehlgeschlagen: ${e.stderr.trim()}`, 'error');
          }
        } else if (!repo.hasHead) {
          return say('Abgebrochen: ohne ersten Commit keine Worktrees.', 'warning');
        } else {
          say('Weiter ohne Commit – Worker sehen die offenen Änderungen nicht.', 'warning');
        }
      }

      // A new run continues after the versions already tagged in this repo; old tags stay untouched.
      const used = await listVersionTags(exec, r);
      const highest = used.length ? Math.max(...used) : 0;
      if (highest > 0) say(`Repo hat schon Versionen bis v${highest}. Dieser Lauf startet bei v${highest + 1}; alte Tags bleiben unangetastet.`);

      state = newRun(cmd.goal, cmd.budgetMs, now(), [], highest + 1, await headCommit(exec, r), cmd.tdd, cmd.mode);
      const docs = findSpecDocs(r);
      if (docs.length) state.specDocs = docs;
      nameSession(state.goal);
      writeLock(r, state);
      activitySinceContinue = false;
      idleContinues = 0;
      persist();
      startTicker();
      updateStatus(ctx);
      pi.sendUserMessage(
        `/skill:live-delivery Live-Delivery-Lauf: ${state.goal}\nBudget: ${formatDuration(state.budgetMs)}. Modus: ${modeOf(state)}${state.tdd ? ' + TDD' : ''} – ${reviewRule(modeOf(state))}\n`
        + (state.specDocs?.length ? `Anforderungen im Repo: ${formatSpecDocs(state.specDocs)}. Lies sie zuerst; sie gelten für Plan, Bau, Tests und Review. Frag nur nach dem, was dort fehlt.\n` : '')
        + (state.firstVersion > 1 ? `Das Repo hat schon Versionen bis v${state.firstVersion - 1}; dieser Lauf beginnt bei v${state.firstVersion}. Benenne den Plan entsprechend (v${state.firstVersion}: …).\n` : '')
        + (state.tdd
          ? `TDD-Modus (Tests zuerst): lege mit ld_begin den Versionsplan (auch als Todos) und das testCommand an. Dann pro Version: Test-Schreiber-Subagent (siehe Skill, Abschnitt TDD), ld_red, bauen bis grün, ld_publish. Beginne mit v${state.firstVersion}, so klein wie möglich.`
          : `Arbeite nach dem Skill live-delivery: lege zuerst mit ld_begin den Versionsplan an (auch als Todos), dann baue v${state.firstVersion} so klein wie möglich und liefere sie mit ld_publish.`),
        { expandPromptTemplates: true },
      );
    },
  });
}
