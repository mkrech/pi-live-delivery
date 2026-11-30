/**
 * Pure core of pi-live-delivery: run state, budget arithmetic, settle decisions and prompt text.
 * No pi or git imports here, so every rule is unit-testable with plain values.
 */

export const STATE_ENTRY = 'ld.state';
export const CONTINUE_MESSAGE = 'ld.continue';
export const STOP_MESSAGE = 'ld.stop';
/** Wrap-up steered into a running agent when the budget runs out mid-work. */
export const WRAPUP_MESSAGE = 'ld.wrapup';
export const DEFAULT_BUDGET_MS = 20 * 60_000;
/** Auto-continues in a row without any tool activity before the loop pauses itself. */
export const MAX_IDLE_CONTINUES = 2;
/** After the wrap-up message the agent gets this long to finish; then the run is aborted and closed. */
export const WRAPUP_GRACE_MS = 3 * 60_000;

export interface Version {
  n: number;
  tag: string;
  summary: string;
  commit: string;
  at: number;
  preview?: string;
  diffstat?: string;
  feedbackIncluded: number;
  /** TDD: red commit of this version, or why it was delivered without a new test. */
  redCommit?: string;
  withoutTest?: string;
}

/** How thoroughly a run checks its versions: fast = no reviewer, medium = one reviewer at the end, strong = reviewer for every version. */
export type Mode = 'fast' | 'medium' | 'strong';
export const MODES: readonly Mode[] = ['fast', 'medium', 'strong'];
export const DEFAULT_MODE: Mode = 'medium';

export function modeOf(s: RunState): Mode {
  return s.mode ?? DEFAULT_MODE;
}

export interface RedStep {
  version: number;
  /** Commit that holds only the new failing tests. */
  commit: string;
  files: string[];
  at: number;
}

export interface Feedback {
  at: number;
  text: string;
  /** Version number the feedback went into; undefined while open. */
  version?: number;
}

export interface RunState {
  id: string;
  goal: string;
  plan: string[];
  budgetMs: number;
  startedAt: number;
  /** First version number of this run; >1 when the repo already has ld/v* tags. */
  firstVersion: number;
  /** HEAD when the run started; diff base for the run's first version. */
  baseCommit?: string;
  versions: Version[];
  feedback: Feedback[];
  /** /ld stop was requested: one wrap-up turn, then the run ends. */
  stopRequested: boolean;
  /** The wrap-up continuation (budget over or stop) was already sent. */
  wrapupSent: boolean;
  /** When the wrap-up message went out; the grace period counts from here. */
  wrapupAt?: number;
  /** Review depth (default medium). */
  mode?: Mode;
  /** Requirement documents found in the repo (SPEC.md, GLOSSARY.md, docs/adr/…), relative paths. */
  specDocs?: string[];
  /** Test-first mode: every version starts with a red ld_red commit, ld_publish needs green tests. */
  tdd?: boolean;
  /** Shell command that runs the project's tests (exit code 0 = green). */
  testCommand?: string;
  /** Red step of the version being built (set by ld_red, cleared by ld_publish). */
  red?: RedStep;
  /** ld_done was called or the run was closed. */
  done: boolean;
  fazit?: string;
  endedAt?: number;
}

export function newRun(goal: string, budgetMs: number, now: number, plan: string[] = [], firstVersion = 1, baseCommit?: string, tdd = false, mode: Mode = DEFAULT_MODE): RunState {
  return {
    mode,
    ...(tdd ? { tdd: true } : {}),
    id: `ld-${now.toString(36)}`,
    goal: goal.trim(),
    plan,
    budgetMs,
    startedAt: now,
    firstVersion,
    ...(baseCommit ? { baseCommit } : {}),
    versions: [],
    feedback: [],
    stopRequested: false,
    wrapupSent: false,
    done: false,
  };
}

export function isActive(s: RunState | undefined): s is RunState {
  return !!s && !s.done;
}

/** "20m", "1h30m", "90s", "45" (minutes), "1.5h". Returns ms or undefined. */
export function parseDuration(input: string): number | undefined {
  const text = input.trim().toLowerCase();
  if (!text) return undefined;
  if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text) * 60_000);
  const re = /(\d+(?:\.\d+)?)\s*(h|min|m|sec|s)/g;
  let total = 0;
  let consumed = '';
  for (const m of text.matchAll(re)) {
    const value = Number(m[1]);
    const unit = m[2];
    total += unit === 'h' ? value * 3_600_000 : unit === 's' || unit === 'sec' ? value * 1000 : value * 60_000;
    consumed += m[0];
  }
  if (!consumed || consumed.replace(/\s/g, '') !== text.replace(/\s/g, '')) return undefined;
  return total > 0 ? Math.round(total) : undefined;
}

export function formatDuration(ms: number): string {
  const totalMin = Math.max(0, Math.round(ms / 60_000));
  if (ms > 0 && totalMin === 0) return '<1 Min';
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? `${h} Std ${m} Min` : `${m} Min`;
}

export function remainingMs(s: RunState, now: number): number {
  return s.startedAt + s.budgetMs - now;
}

export function budgetOver(s: RunState, now: number): boolean {
  return remainingMs(s, now) <= 0;
}

export function nextVersion(s: RunState): number {
  return s.versions.length === 0 ? s.firstVersion : Math.max(...s.versions.map((v) => v.n)) + 1;
}

export function openFeedback(s: RunState): Feedback[] {
  return s.feedback.filter((f) => f.version === undefined);
}

/** Parse `/ld` arguments into a command. The last word may be a budget ("Todo-CLI bauen 30m"). */
export type LdCommand =
  | { kind: 'status' }
  | { kind: 'stop' }
  | { kind: 'versions'; n?: number }
  | { kind: 'budget'; ms?: number; raw: string }
  | { kind: 'start'; goal: string; budgetMs: number; tdd: boolean; mode: Mode }
  | { kind: 'mode'; mode?: Mode; raw: string }
  | { kind: 'board' }
  | { kind: 'help' };

export function parseCommand(args: string): LdCommand {
  const text = args.trim();
  if (!text || text === 'status') return { kind: 'status' };
  if (text === 'help' || text === '?') return { kind: 'help' };
  if (text === 'stop') return { kind: 'stop' };
  if (text === 'board') return { kind: 'board' };
  const versions = /^versions?(?:\s+v?(\d+))?$/i.exec(text);
  if (versions) return { kind: 'versions', n: versions[1] ? Number(versions[1]) : undefined };
  const modeCmd = /^mode(?:\s+(\S+))?$/i.exec(text);
  if (modeCmd) {
    const m = modeCmd[1]?.toLowerCase();
    return { kind: 'mode', mode: MODES.includes(m as Mode) ? (m as Mode) : undefined, raw: modeCmd[1] ?? '' };
  }
  const budget = /^budget\s+(.+)$/i.exec(text);
  if (budget) return { kind: 'budget', ms: parseDuration(budget[1]), raw: budget[1] };
  // Trailing options in any order: a budget ("20m"), a mode (fast|medium|strong) and/or "tdd".
  const words = text.split(/\s+/);
  let budgetMs: number | undefined;
  let tdd = false;
  let mode: Mode | undefined;
  while (words.length > 1) {
    const w = words[words.length - 1];
    const lw = w.toLowerCase();
    if (lw === 'tdd' && !tdd) tdd = true;
    else if (!mode && MODES.includes(lw as Mode)) mode = lw as Mode;
    else if (budgetMs === undefined && parseDuration(w) !== undefined) budgetMs = parseDuration(w);
    else break;
    words.pop();
  }
  return { kind: 'start', goal: words.join(' '), budgetMs: budgetMs ?? DEFAULT_BUDGET_MS, tdd, mode: mode ?? DEFAULT_MODE };
}

export interface SettleInput {
  state: RunState | undefined;
  now: number;
  outcome: 'completed' | 'aborted' | 'error';
  /** Another extension already requested a continuation at this boundary. */
  alreadyContinuing: boolean;
  /** Tool calls ran since the previous auto-continue. */
  activitySinceContinue: boolean;
  idleContinues: number;
  /** Last assistant text of the run (to detect a question to the user). */
  lastAssistantText: string;
}

export type SettleDecision =
  | { action: 'none'; reason: string }
  | { action: 'continue'; message: string }
  | { action: 'wrapup'; message: string }
  | { action: 'pause'; reason: string };

/** Bare "keep going" messages carry no feedback; they only nudge the agent on. */
const CONTROL_INPUTS = [
  /^(bitte )?(mach(e)? |mal )*weiter( machen| so)?( bitte)?$/,
  /^(bitte )?weitermachen( bitte)?$/,
  /^(ok|okay|jo|go|go on|go ahead|los|los gehts|continue|fortfahren|re|retry|nochmal)( bitte)?$/,
];

/** True for a user message that only says "go on" (e.g. "weiter", "Mach weiter!", "weiter machen bitte"). */
export function isControlInput(text: string): boolean {
  const t = text.toLowerCase().replace(/['’]/g, '').replace(/[.!…,;:\s]+/g, ' ').trim();
  return CONTROL_INPUTS.some((re) => re.test(t));
}

/** True when the agent ended its turn by asking the user something. */
export function endsWithQuestion(text: string): boolean {
  const tail = text.trim().split('\n').filter((l) => l.trim()).pop() ?? '';
  return /\?\s*[*_`)"'»]*$/.test(tail.trim());
}

export function decideSettle(i: SettleInput): SettleDecision {
  const s = i.state;
  if (!isActive(s)) return { action: 'none', reason: 'no active run' };
  if (i.outcome !== 'completed') return { action: 'none', reason: `run ${i.outcome}` };
  if (i.alreadyContinuing) return { action: 'none', reason: 'another extension continues' };
  if (s.stopRequested || budgetOver(s, i.now)) {
    if (s.wrapupSent) return { action: 'none', reason: 'wrap-up already sent' };
    return { action: 'wrapup', message: wrapupMessage(s, i.now) };
  }
  if (endsWithQuestion(i.lastAssistantText)) return { action: 'none', reason: 'waiting for the user' };
  if (!i.activitySinceContinue && i.idleContinues >= MAX_IDLE_CONTINUES) {
    return { action: 'pause', reason: `no tool activity after ${i.idleContinues} auto-continues` };
  }
  return { action: 'continue', message: continueMessage(s, i.now) };
}

export function continueMessage(s: RunState, now: number): string {
  const open = openFeedback(s).length;
  const last = s.versions.at(-1);
  return [
    `[live-delivery] Restbudget ${formatDuration(remainingMs(s, now))}.`,
    last ? `Zuletzt geliefert: v${last.n} – ${last.summary}.` : `Noch keine Version geliefert: bring v${nextVersion(s)} so klein wie möglich zum Laufen und liefere sie mit ld_publish.`,
    open > 0 ? `${open} offene(s) Feedback – sieh es mit ld_status an und berücksichtige es in der nächsten Version.` : '',
    s.tdd
      ? `TDD: zuerst die Tests für v${nextVersion(s)} (Test-Schreiber), ld_red, dann bauen bis grün, ld_publish.`
      : 'Plane die nächste Version anhand der echten Ergebnisse, baue, prüfe und liefere sie mit ld_publish.',
    'Laufen Worker im Hintergrund, nutze `subagent wait` statt aufzuhören. Ist das Ziel vollständig erreicht, rufe ld_done auf.',
  ].filter(Boolean).join(' ');
}

export function wrapupMessage(s: RunState, now: number): string {
  const why = s.stopRequested ? 'Der Nutzer hat /ld stop ausgelöst.' : `Das Budget (${formatDuration(s.budgetMs)}) ist aufgebraucht.`;
  void now;
  return [
    `[live-delivery] ${why} Beginne nichts Neues.`,
    'Ist der aktuelle Stand lauffähig (Tests grün) und gibt es seit der letzten Version Änderungen, liefere ihn mit ld_publish.',
    'Ist die angefangene Version nicht in wenigen Minuten lauffähig: nicht weiter debuggen, nicht liefern – der Stand bleibt unkommittet liegen –, sondern im Fazit als offen nennen.',
    'Beende laufende Subagents (subagent interrupt) und warte nicht mehr auf sie.',
    'Bring die Todos auf den Stand (todo_write, falls verfügbar): gelieferte Versionen abhaken, nicht geschaffte entfernen oder im Fazit nennen.',
    `Dann ld_done mit kurzem Fazit. Nach ${formatDuration(WRAPUP_GRACE_MS)} bricht live-delivery den Lauf sonst selbst ab.`,
  ].join(' ');
}

/** True when the grace period after the wrap-up message is over and the run is still open. */
export function graceOver(s: RunState | undefined, now: number): boolean {
  return isActive(s) && s.wrapupSent && typeof s.wrapupAt === 'number' && now - s.wrapupAt >= WRAPUP_GRACE_MS;
}

/** System-prompt section while a run is active. Budget is rounded to minutes to keep it stable. */
export function promptSection(s: RunState, now: number): string {
  const lines = [
    '## Live-Delivery-Lauf (aktiv)',
    `Ziel: ${s.goal}`,
    `Budget: ${formatDuration(s.budgetMs)}, verbleibend ca. ${formatDuration(remainingMs(s, now))}.`,
    `Gelieferte Versionen: ${s.versions.length === 0 ? 'keine' : s.versions.map((v) => `v${v.n}`).join(', ')}. Nächste: v${nextVersion(s)}.`,
    `Offenes Feedback: ${openFeedback(s).length}.`,
    `Modus: ${modeOf(s)}${s.tdd ? ' + TDD' : ''}.`,
    ...(s.specDocs?.length ? [`Anforderungen: ${formatSpecDocs(s.specDocs)}. ${SPEC_RULE}`] : []),
    'Arbeitsweise (Details im Skill `live-delivery`):',
    `- Die erste Version (v${s.firstVersion}) so klein wie möglich, aber lauffähig. Jede weitere Version auf Basis der echten Ergebnisse und des Feedbacks.`,
    '- Jede Version bringt sichtbaren Fortschritt (neue Fähigkeit, umgesetztes Feedback, behobener Fehler). Kleinkram sammeln und mit der nächsten echten Version liefern, keine Mini-Versionen.',
    '- Versionsplan als Todos (todo_write), eine Version pro Eintrag.',
    `- Jede Version: bauen, testen, ld_publish. ${reviewRule(modeOf(s))}`,
    '- Liefern nur mit ld_publish (commit + tag). Nicht selbst committen oder taggen, ld/*-Tags nie löschen oder verschieben.',
    '- Unabhängige Teile ab v2 parallel mit `subagent` und `isolate: true`, höchstens 3 Worker gleichzeitig.',
    '- Ändert oder widerspricht Feedback dem Ziel, das Ziel mit ld_begin (goal) nachziehen.',
    '- Keine Bildschirmfotos, keine Steuerung der Programme des Nutzers (screencapture, osascript, Fenster/Tabs neu laden). Höchstens eine Seite mit `open` öffnen, wenn der Nutzer das will.',
    '- Am Ende oder wenn das Ziel erreicht ist: erst die Todos abgleichen (gelieferte abhaken, nicht geschaffte entfernen), dann ld_done.',
  ];
  if (s.tdd) lines.push(...tddPromptLines(s));
  if (s.stopRequested) lines.push('- STOPP angefordert: nichts Neues beginnen, abschließen.');
  return lines.join('\n');
}

export function statusText(s: RunState | undefined, now: number): string {
  if (!s) return 'Kein Live-Delivery-Lauf. Starten mit `/ld <aufgabe> [20m]`.';
  const head = s.done
    ? `Lauf beendet: ${s.goal}${s.fazit ? `\nFazit: ${s.fazit}` : ''}`
    : `Lauf aktiv: ${s.goal}\nRestbudget: ${formatDuration(remainingMs(s, now))} von ${formatDuration(s.budgetMs)}${s.stopRequested ? ' (Stopp angefordert)' : ''}`;
  const plan = s.plan.length ? `\nPlan:\n${s.plan.map((p, i) => `  ${i + 1}. ${p}`).join('\n')}` : '';
  const versions = s.versions.length
    ? `\nVersionen:\n${s.versions.map((v) => `  v${v.n} (${v.tag}, ${v.commit.slice(0, 7)}): ${v.summary}${v.preview ? `\n     Vorschau: ${v.preview}` : ''}`).join('\n')}`
    : '\nVersionen: noch keine';
  const open = openFeedback(s);
  const fb = open.length ? `\nOffenes Feedback:\n${open.map((f) => `  - ${f.text}`).join('\n')}` : '\nOffenes Feedback: keins';
  const docs = s.specDocs?.length ? `\nAnforderungen: ${formatSpecDocs(s.specDocs)}` : '';
  return head + `\nModus: ${modeOf(s)}${s.tdd ? ' + TDD' : ''}` + docs + tddStatus(s) + plan + versions + fb;
}

/** Latest persisted state on the session branch (custom entries written with appendEntry). */
export function stateFromEntries(entries: readonly unknown[]): RunState | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i] as { type?: string; customType?: string; data?: unknown } | null;
    if (e && e.type === 'custom' && e.customType === STATE_ENTRY) {
      const data = e.data as RunState | null | undefined;
      if (!data || typeof data !== 'object' || typeof data.goal !== 'string') return undefined;
      const s = structuredClone(data);
      // Runs persisted before firstVersion existed always started at v1.
      if (typeof s.firstVersion !== 'number') s.firstVersion = 1;
      return s;
    }
  }
  return undefined;
}

/** Text of the last assistant message in a list of agent/LLM messages. */
export function lastAssistantText(messages: readonly unknown[] | undefined): string {
  if (!messages) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string; content?: unknown } | null;
    if (!m || m.role !== 'assistant') continue;
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) {
      return m.content
        .filter((c: { type?: string }) => c && c.type === 'text')
        .map((c: { text?: string }) => c.text ?? '')
        .join('\n');
    }
    return '';
  }
  return '';
}

// ── run lock: one live-delivery run per working tree ─────────────────────────

/** A lock without heartbeat for this long counts as abandoned. */
export const LOCK_STALE_MS = 10 * 60_000;

/** Content of `.ld/lock` in the repo root (one per working tree). */
export interface RunLock {
  runId: string;
  sessionId?: string;
  pid: number;
  host: string;
  goal: string;
  startedAt: number;
  heartbeat: number;
}

export interface LockOwner {
  /** Run id of the caller; undefined when it is about to start a new run. */
  runId?: string;
  sessionId?: string;
  pid: number;
  host: string;
}

export type LockCheck =
  | { kind: 'free' }
  | { kind: 'own' }
  | { kind: 'held'; lock: RunLock }
  | { kind: 'stale'; lock: RunLock; reason: string };

/**
 * Decide what an existing lock means for the caller. `pidAlive` is injected so the rule is
 * testable; it is only consulted for locks written on the same host.
 */
export function checkLock(lock: RunLock | undefined, me: LockOwner, now: number, pidAlive: (pid: number) => boolean): LockCheck {
  if (!lock) return { kind: 'free' };
  if (me.runId && lock.runId === me.runId) return { kind: 'own' };
  if (lock.host === me.host) {
    // pi runs one session at a time: a lock of this very process from another session is left over.
    if (lock.pid === me.pid && lock.sessionId !== me.sessionId) return { kind: 'stale', lock, reason: 'die Session ist in diesem pi nicht mehr aktiv' };
    if (lock.pid !== me.pid && !pidAlive(lock.pid)) return { kind: 'stale', lock, reason: 'der pi-Prozess läuft nicht mehr' };
  }
  if (now - lock.heartbeat > LOCK_STALE_MS) {
    return { kind: 'stale', lock, reason: `kein Lebenszeichen seit ${formatDuration(now - lock.heartbeat)}` };
  }
  return { kind: 'held', lock };
}

/** Parse `.ld/lock`; anything unreadable counts as no lock. */
export function parseLock(raw: string | undefined): RunLock | undefined {
  if (!raw) return undefined;
  try {
    const l = JSON.parse(raw) as Partial<RunLock>;
    if (typeof l.runId !== 'string' || typeof l.pid !== 'number' || typeof l.heartbeat !== 'number') return undefined;
    return { goal: '', host: '', startedAt: l.heartbeat, ...l } as RunLock;
  } catch {
    return undefined;
  }
}

export function heldMessage(lock: RunLock, now: number): string {
  return [
    `In diesem Repo läuft schon ein Live-Delivery-Lauf: "${lock.goal}"`,
    `(Session ${lock.sessionId ?? 'unbekannt'}, pi-Prozess ${lock.pid}, gestartet vor ${formatDuration(now - lock.startedAt)}).`,
    'Zwei Läufe im selben Arbeitsstand würden sich gegenseitig in die Commits schreiben.',
    'Beende den anderen Lauf dort mit /ld stop, oder arbeite parallel in einem eigenen Worktree (git worktree add …).',
  ].join(' ');
}

// ── TDD ──────────────────────────────────────────────────────────────────────

/** Red step of the version currently being built, if ld_red was called for it. */
export function currentRed(s: RunState): RedStep | undefined {
  return s.red && s.red.version === nextVersion(s) ? s.red : undefined;
}

function tddStatus(s: RunState): string {
  if (!s.tdd) return '';
  const red = currentRed(s);
  const step = s.done ? '' : red ? ` · v${red.version} rot (${red.commit.slice(0, 7)}: ${red.files.join(', ')})` : ` · v${nextVersion(s)}: noch kein ld_red`;
  return `\nTDD: an · Tests: ${s.testCommand ? `\`${s.testCommand}\`` : 'noch kein testCommand (ld_begin)'}${step}`;
}

function tddPromptLines(s: RunState): string[] {
  const red = currentRed(s);
  return [
    '### TDD-Modus (Tests zuerst)',
    `- Test-Kommando: ${s.testCommand ? `\`${s.testCommand}\`` : 'fehlt – mit ld_begin (testCommand) festlegen'}.`,
    '- Pro Version: 1. Test-Schreiber-Subagent schreibt nur Tests (Verhalten von außen, Seiteneffekte in temporäre Verzeichnisse), 2. auf ihn warten,',
    '  3. ld_red mit den Testdateien (Tests müssen rot sein; nur Testdateien geändert), 4. bauen bis grün, ohne die Testdateien zu ändern, 5. ld_publish (prüft grün).',
    '- Dem Test-Schreiber nur die Anforderungen aus dem Lauf geben (Ziel, Planzeile, Feedback) – keine erwarteten Werte oder Lösungen.',
    '- Immer nur eine Version zur Zeit: Test-Schreiber für die nächste Version erst nach ld_publish der laufenden starten; keine Tests vorab, keine Testdateien beiseiteschieben.',
    '- Der Test-Schreiber fragt nie selbst (kein ask_user_question), sondern liefert FRAGEN in seinem Bericht.',
    '- FRAGEN nur zu Dingen, die das Ergebnis ändern (höchstens 5): dem Nutzer stellen und auf die Antwort warten; Antworten wörtlich per subagent send weitergeben, ohne eigene Beispiele. Höchstens eine Fragerunde pro Version; Wortlaut/Format/Exotisches entscheidet der Test-Schreiber als ANNAHME und prüft es nicht wortgenau.',
    '- Nie eine Prüfung umgehen: vor ld_red keinen Produktionscode schreiben, nichts verschieben/verstecken (z. B. nach /tmp), damit ld_red oder ld_publish es nicht sehen. Lehnt eine Prüfung ab: Ursache beheben oder den Nutzer fragen.',
    '- Reine Darstellungsänderung ohne sinnvollen Test: ld_publish mit withoutTest: "<Grund>".',
    red ? `- Stand: v${red.version} ist rot (${red.files.join(', ')}). Jetzt bauen bis grün.` : `- Stand: für v${nextVersion(s)} fehlt noch ld_red.`,
  ];
}

/** Reviewer rule of a mode, for the system prompt. */
export function reviewRule(mode: Mode): string {
  const how = 'Reviewer-Subagent ohne `isolate`, mit `cwd` im Repo (die neue Version liegt noch unkommittet im Arbeitsstand).';
  if (mode === 'fast') return 'Modus fast: KEIN Reviewer – selbst testen und liefern.';
  if (mode === 'strong') return `Modus strong: vor JEDEM ld_publish ab v2 (bei der ersten Version optional) einen ${how}`;
  return `Modus medium: nur EIN Review pro Lauf – vor dem ld_publish der letzten Version (Ziel erreicht oder Budget wird knapp) einen ${how} Davor kein Reviewer.`;
}

// ── requirement documents ────────────────────────────────────────────────────

/** How the agent treats requirement documents found in the repo. */
export const SPEC_RULE =
  'Sie gelten für Plan, Bau, Tests und Review; frag nur nach dem, was dort fehlt. '
  + 'Widerspricht Feedback des Nutzers einem Dokument, gilt das Feedback – dann das Dokument anpassen.';

/** Short list for prompts: at most 8 paths, then "+ n weitere". */
export function formatSpecDocs(docs: readonly string[]): string {
  const shown = docs.slice(0, 8).join(', ');
  return docs.length > 8 ? `${shown} + ${docs.length - 8} weitere` : shown;
}

/** Pick requirement documents from a list of repo-relative paths. */
export function pickSpecDocs(paths: readonly string[]): string[] {
  const top = new Set(['SPEC.md', 'GLOSSARY.md', 'GLOSSARY-MAP.md']);
  return paths
    .filter((p) => top.has(p) || /^docs\/adr\/[^/]+\.md$/i.test(p))
    .sort((a, b) => (a.includes('/') === b.includes('/') ? a.localeCompare(b) : a.includes('/') ? 1 : -1));
}

// ── board: the whole run at a glance (ld-status, a pane next to pi) ─────────

function oneLine(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return max > 1 && t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

function clock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** HH:MM for today, otherwise DD.MM. (older runs). */
function when(ms: number, now: number): string {
  const d = new Date(ms);
  const t = new Date(now);
  return d.toDateString() === t.toDateString() ? clock(ms) : `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.`;
}

/** Plan line of the version being built: the one starting with "v<n>", else by position. */
export function currentPlanItem(s: RunState): string | undefined {
  const n = nextVersion(s);
  const tagged = s.plan.find((p) => new RegExp(`^\\s*v${n}\\b`, 'i').test(p));
  if (tagged) return tagged;
  const untagged = s.plan.every((p) => !/^\s*v\d+\b/i.test(p));
  return untagged ? s.plan[n - s.firstVersion] : undefined;
}

/** A version tagged by an earlier run (from git tags), for the board. */
export interface TagVersion {
  n: number;
  at: number;
  summary: string;
}

export interface BoardOptions {
  width?: number;
  /** ANSI colours (off for tests, NO_COLOR or a pipe). */
  color?: boolean;
  /** ld/v* tags of earlier runs in this repo. */
  earlier?: TagVersion[];
  /** At most this many earlier versions are listed (default: all). */
  earlierMax?: number;
}

const STRIP_VN = /^\s*v\d+\s*[:\-–]\s*/i;

/** "3 files changed, 222 insertions(+), 34 deletions(-)" → "3 Dateien +222 −34". */
function shortStat(diffstat: string | undefined): string {
  if (!diffstat) return '';
  const files = /(\d+) files? changed/.exec(diffstat)?.[1];
  const plus = /(\d+) insertions?/.exec(diffstat)?.[1];
  const minus = /(\d+) deletions?/.exec(diffstat)?.[1];
  return [files ? `${files} ${files === '1' ? 'Datei' : 'Dateien'}` : '', plus ? `+${plus}` : '', minus ? `−${minus}` : ''].filter(Boolean).join(' ');
}

/**
 * Lines for the run board: header with mode and a budget bar, the plan as a checklist, every
 * delivered version (newest first, with time, feedback and diff size), versions of earlier runs
 * from the repo's tags, open feedback and how to try the latest version.
 */
export function renderBoard(s: RunState | undefined, now: number, opts: BoardOptions | number = {}): string[] {
  const o: BoardOptions = typeof opts === 'number' ? { width: opts } : opts;
  const w = Math.max(28, o.width ?? 60);
  const paint = (code: string) => (t: string) => (o.color ? `\x1b[${code}m${t}\x1b[0m` : t);
  const bold = paint('1');
  const dim = paint('2');
  const green = paint('32');
  const yellow = paint('33');
  const cyan = paint('36');
  const red = paint('31');
  const section = (t: string) => bold(cyan(t));
  const fit = (t: string, max = w) => oneLine(t, max);

  const allNums = [...(s?.versions.map((v) => v.n) ?? []), ...(o.earlier ?? []).map((t) => t.n), s ? nextVersion(s) : 0];
  const vw = Math.max(2, ...allNums.map((n) => `v${n}`.length));
  const vtag = (n: number) => `v${n}`.padEnd(vw);
  const lines: string[] = [];
  if (!s) {
    lines.push(bold('LD · kein Lauf'), '', dim('Starten in pi: /ld <aufgabe> [20m]'));
  } else {
    // header
    lines.push(bold(fit(`LD · ${s.goal}`)));
    const mode = `${modeOf(s)}${s.tdd ? '+tdd' : ''}`;
    const rest = remainingMs(s, now);
    const stateText = s.done
      ? `beendet ${s.endedAt ? clock(s.endedAt) : ''}`.trim()
      : s.stopRequested || s.wrapupSent || rest <= 0
        ? 'schließt ab'
        : `${formatDuration(rest)} übrig`;
    const total = `/ ${formatDuration(s.budgetMs)}`;
    // the bar takes what is left of the line, between 4 and 20 cells
    const barW = Math.min(20, Math.max(4, w - mode.length - stateText.length - total.length - 5));
    const used = s.done ? 1 : Math.min(1, Math.max(0, (now - s.startedAt) / s.budgetMs));
    const filled = Math.round(used * barW);
    const bar = (rest <= 0 || s.done ? dim : used > 0.8 ? yellow : green)('█'.repeat(filled)) + dim('░'.repeat(barW - filled));
    const state = s.done ? dim(stateText) : stateText === 'schließt ab' ? yellow(stateText) : stateText;
    lines.push(`${bold(mode)}  ${bar}  ${state} ${dim(total)}`);
    if (!s.done) {
      const plan = currentPlanItem(s)?.replace(STRIP_VN, '');
      const redStep = s.tdd && currentRed(s) ? red(' (rot)') : '';
      lines.push(yellow('▶ ') + fit(`baut v${nextVersion(s)}${plan ? `: ${plan}` : ''}`, w - 8) + redStep);
    }

    // plan as a checklist
    if (s.plan.length) {
      lines.push('', section('Plan'));
      const delivered = new Set(s.versions.map((v) => v.n));
      const next = nextVersion(s);
      s.plan.forEach((p, i) => {
        const n = Number(/^\s*v(\d+)\b/i.exec(p)?.[1] ?? s.firstVersion + i);
        const mark = delivered.has(n) ? green('✓') : !s.done && n === next ? yellow('▶') : dim('○');
        const text = fit(`${vtag(n)} ${p.replace(STRIP_VN, '')}`, w - 4);
        lines.push(`  ${mark} ${delivered.has(n) ? text : !s.done && n === next ? text : dim(text)}`);
      });
    }

    // versions of this run
    lines.push('', section(s.versions.length ? `Versionen (${s.versions.length})` : 'Versionen: noch keine'));
    for (const v of [...s.versions].reverse()) {
      const meta = [v.feedbackIncluded ? `+${v.feedbackIncluded} Feedback` : '', shortStat(v.diffstat)].filter(Boolean).join(' · ');
      lines.push(`  ${bold(vtag(v.n))} ${dim(when(v.at, now))} ${fit(v.summary.replace(STRIP_VN, ''), w - vw - 9)}`);
      if (meta) lines.push(`  ${' '.repeat(vw + 7)}${dim(fit(meta, w - vw - 9))}`);
    }

    // open feedback
    const open = openFeedback(s);
    if (open.length) {
      lines.push('', section(`Feedback offen (${open.length})`));
      for (const f of open.slice(-3)) lines.push(`  ${fit(`„${f.text}“`, w - 2)}`);
    }

    // how to try the latest version
    const last = s.versions.at(-1);
    if (last?.preview) lines.push('', section(`Ausprobieren v${last.n}`), `  ${dim(fit(last.preview, w - 2))}`);
    if (s.done && s.fazit) lines.push('', section('Fazit'), `  ${fit(s.fazit, w - 2)}`);
  }

  // earlier runs (from tags)
  const known = new Set(s?.versions.map((v) => v.n) ?? []);
  const earlier = (o.earlier ?? []).filter((t) => !known.has(t.n)).sort((a, b) => b.n - a.n);
  if (earlier.length) {
    const max = o.earlierMax ?? Infinity;
    lines.push('', section(`Frühere Läufe (${earlier.length})`));
    for (const t of earlier.slice(0, max)) lines.push(dim(`  ${vtag(t.n)} ${when(t.at, now)} ${fit(t.summary.replace(STRIP_VN, ''), w - vw - 9)}`));
    if (earlier.length > max) lines.push(dim(`  … ${earlier.length - max} weitere (/ld versions)`));
  }
  return lines;
}
