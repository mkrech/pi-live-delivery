import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_BUDGET_MS, MAX_IDLE_CONTINUES, STATE_ENTRY, continueMessage, decideSettle, endsWithQuestion, formatDuration,
  LOCK_STALE_MS, WRAPUP_GRACE_MS, checkLock, currentPlanItem, renderBoard, formatSpecDocs, pickSpecDocs, graceOver, wrapupMessage, isControlInput, lastAssistantText, newRun, parseLock, nextVersion, parseCommand, parseDuration, promptSection, remainingMs,
  stateFromEntries, statusText, type SettleInput,
} from '../src/core.ts';

const T0 = 1_700_000_000_000;
const MIN = 60_000;

test('parseDuration', () => {
  assert.equal(parseDuration('20m'), 20 * MIN);
  assert.equal(parseDuration('20 min'), 20 * MIN);
  assert.equal(parseDuration('1h30m'), 90 * MIN);
  assert.equal(parseDuration('1.5h'), 90 * MIN);
  assert.equal(parseDuration('90s'), 90_000);
  assert.equal(parseDuration('45'), 45 * MIN);
  assert.equal(parseDuration('bauen'), undefined);
  assert.equal(parseDuration('20mx'), undefined);
  assert.equal(parseDuration(''), undefined);
  assert.equal(parseDuration('0m'), undefined);
});

test('formatDuration', () => {
  assert.equal(formatDuration(20 * MIN), '20 Min');
  assert.equal(formatDuration(90 * MIN), '1 Std 30 Min');
  assert.equal(formatDuration(10_000), '<1 Min');
  assert.equal(formatDuration(-5 * MIN), '0 Min');
});

test('parseCommand', () => {
  assert.deepEqual(parseCommand(''), { kind: 'status' });
  assert.deepEqual(parseCommand('status'), { kind: 'status' });
  assert.deepEqual(parseCommand('stop'), { kind: 'stop' });
  assert.deepEqual(parseCommand('versions'), { kind: 'versions', n: undefined });
  assert.deepEqual(parseCommand('versions v2'), { kind: 'versions', n: 2 });
  assert.deepEqual(parseCommand('budget 30m'), { kind: 'budget', ms: 30 * MIN, raw: '30m' });
  assert.deepEqual(parseCommand('Todo-CLI in Python 30m'), { kind: 'start', goal: 'Todo-CLI in Python', budgetMs: 30 * MIN, tdd: false, mode: 'medium' });
  assert.deepEqual(parseCommand('Todo-CLI in Python'), { kind: 'start', goal: 'Todo-CLI in Python', budgetMs: DEFAULT_BUDGET_MS, tdd: false, mode: 'medium' });
  // a single word that looks like a number stays the goal
  assert.deepEqual(parseCommand('2048'), { kind: 'start', goal: '2048', budgetMs: DEFAULT_BUDGET_MS, tdd: false, mode: 'medium' });
  // tdd and budget as trailing options, in any order
  assert.deepEqual(parseCommand('Rechner 20m tdd'), { kind: 'start', goal: 'Rechner', budgetMs: 20 * MIN, tdd: true, mode: 'medium' });
  assert.deepEqual(parseCommand('Rechner tdd 20m'), { kind: 'start', goal: 'Rechner', budgetMs: 20 * MIN, tdd: true, mode: 'medium' });
  assert.deepEqual(parseCommand('Rechner TDD'), { kind: 'start', goal: 'Rechner', budgetMs: DEFAULT_BUDGET_MS, tdd: true, mode: 'medium' });
  assert.deepEqual(parseCommand('Rechner 20m strong tdd'), { kind: 'start', goal: 'Rechner', budgetMs: 20 * MIN, tdd: true, mode: 'strong' });
  assert.deepEqual(parseCommand('Rechner FAST'), { kind: 'start', goal: 'Rechner', budgetMs: DEFAULT_BUDGET_MS, tdd: false, mode: 'fast' });
  assert.deepEqual(parseCommand('fast'), { kind: 'start', goal: 'fast', budgetMs: DEFAULT_BUDGET_MS, tdd: false, mode: 'medium' });
  assert.deepEqual(parseCommand('board'), { kind: 'board' });
  assert.deepEqual(parseCommand('mode strong'), { kind: 'mode', mode: 'strong', raw: 'strong' });
  assert.deepEqual(parseCommand('mode turbo'), { kind: 'mode', mode: undefined, raw: 'turbo' });
  assert.deepEqual(parseCommand('tdd'), { kind: 'start', goal: 'tdd', budgetMs: DEFAULT_BUDGET_MS, tdd: false, mode: 'medium' });
});

test('nextVersion and remaining budget', () => {
  const s = newRun('x', 20 * MIN, T0);
  assert.equal(nextVersion(s), 1);
  s.versions.push({ n: 1, tag: 'ld/v1', summary: 'a', commit: 'c', at: T0, feedbackIncluded: 0 });
  s.versions.push({ n: 2, tag: 'ld/v2', summary: 'b', commit: 'd', at: T0, feedbackIncluded: 0 });
  assert.equal(nextVersion(s), 3);
  assert.equal(remainingMs(s, T0 + 5 * MIN), 15 * MIN);
});

test('nextVersion continues after versions already tagged in the repo', () => {
  const s = newRun('x', 20 * MIN, T0, [], 3);
  assert.equal(s.firstVersion, 3);
  assert.equal(nextVersion(s), 3);
  assert.match(promptSection(s, T0), /Nächste: v3/);
  assert.match(continueMessage(s, T0 + MIN), /bring v3 so klein wie möglich/);
  s.versions.push({ n: 3, tag: 'ld/v3', summary: 'a', commit: 'c', at: T0, feedbackIncluded: 0 });
  assert.equal(nextVersion(s), 4);
  assert.match(continueMessage(s, T0 + MIN), /Zuletzt geliefert: v3/);
});

test('endsWithQuestion', () => {
  assert.equal(endsWithQuestion('Soll ich die DB nehmen?'), true);
  assert.equal(endsWithQuestion('Fertig.\n\nWelche Variante möchtest du? '), true);
  assert.equal(endsWithQuestion('**Passt das?**'), true);
  assert.equal(endsWithQuestion('v1 ist geliefert.'), false);
  assert.equal(endsWithQuestion('Ist das ok? Ich mache weiter.'), false);
  assert.equal(endsWithQuestion(''), false);
});

function input(over: Partial<SettleInput> = {}): SettleInput {
  return {
    state: newRun('Todo-CLI', 20 * MIN, T0),
    now: T0 + MIN,
    outcome: 'completed',
    alreadyContinuing: false,
    activitySinceContinue: true,
    idleContinues: 0,
    lastAssistantText: 'v1 ist fertig.',
    ...over,
  };
}

test('decideSettle: continue while budget remains', () => {
  const d = decideSettle(input());
  assert.equal(d.action, 'continue');
  assert.match((d as { message: string }).message, /Restbudget 19 Min/);
  assert.match((d as { message: string }).message, /v1 so klein wie möglich/);
});

test('decideSettle: no run, aborted, error, other extension', () => {
  assert.equal(decideSettle(input({ state: undefined })).action, 'none');
  assert.equal(decideSettle(input({ outcome: 'aborted' })).action, 'none');
  assert.equal(decideSettle(input({ outcome: 'error' })).action, 'none');
  assert.equal(decideSettle(input({ alreadyContinuing: true })).action, 'none');
  const done = newRun('x', 20 * MIN, T0);
  done.done = true;
  assert.equal(decideSettle(input({ state: done })).action, 'none');
});

test('decideSettle: question to the user is respected', () => {
  assert.equal(decideSettle(input({ lastAssistantText: 'Welche Datenbank soll ich nehmen?' })).action, 'none');
});

test('decideSettle: budget over → one wrap-up, then nothing', () => {
  const s = newRun('x', 10 * MIN, T0);
  const d = decideSettle(input({ state: s, now: T0 + 11 * MIN }));
  assert.equal(d.action, 'wrapup');
  assert.match((d as { message: string }).message, /aufgebraucht/);
  s.wrapupSent = true;
  assert.equal(decideSettle(input({ state: s, now: T0 + 11 * MIN })).action, 'none');
});

test('decideSettle: stop request → wrap-up even if budget remains, even after a question', () => {
  const s = newRun('x', 60 * MIN, T0);
  s.stopRequested = true;
  const d = decideSettle(input({ state: s, lastAssistantText: 'Weiter?' }));
  assert.equal(d.action, 'wrapup');
  assert.match((d as { message: string }).message, /\/ld stop/);
});

test('decideSettle: idle loop guard pauses', () => {
  assert.equal(decideSettle(input({ activitySinceContinue: false, idleContinues: MAX_IDLE_CONTINUES })).action, 'pause');
  assert.equal(decideSettle(input({ activitySinceContinue: false, idleContinues: MAX_IDLE_CONTINUES - 1 })).action, 'continue');
  assert.equal(decideSettle(input({ activitySinceContinue: true, idleContinues: 99 })).action, 'continue');
});

test('continue message mentions open feedback and last version', () => {
  const s = newRun('x', 20 * MIN, T0);
  s.versions.push({ n: 1, tag: 'ld/v1', summary: 'Grundgerüst', commit: 'abc', at: T0, feedbackIncluded: 0 });
  s.feedback.push({ at: T0, text: 'Bitte mit Farben' });
  const d = decideSettle(input({ state: s }));
  const msg = (d as { message: string }).message;
  assert.match(msg, /v1 – Grundgerüst/);
  assert.match(msg, /1 offene\(s\) Feedback/);
});

test('promptSection and statusText', () => {
  const s = newRun('Todo-CLI', 20 * MIN, T0, ['v1 add/list', 'v2 done']);
  const p = promptSection(s, T0);
  assert.match(p, /Ziel: Todo-CLI/);
  assert.match(p, /Nächste: v1/);
  const st = statusText(s, T0 + 5 * MIN);
  assert.match(st, /Restbudget: 15 Min von 20 Min/);
  assert.match(st, /1\. v1 add\/list/);
  assert.match(statusText(undefined, T0), /Kein Live-Delivery-Lauf/);
});

test('stateFromEntries takes the latest state entry and clones it', () => {
  const a = newRun('a', MIN, T0);
  const b = newRun('b', MIN, T0);
  const entries = [
    { type: 'message' },
    { type: 'custom', customType: STATE_ENTRY, data: a },
    { type: 'custom', customType: 'other', data: {} },
    { type: 'custom', customType: STATE_ENTRY, data: b },
    { type: 'message' },
  ];
  const s = stateFromEntries(entries);
  assert.equal(s?.goal, 'b');
  assert.notEqual(s, b);
  assert.equal(stateFromEntries([]), undefined);
  assert.equal(stateFromEntries([{ type: 'custom', customType: STATE_ENTRY, data: null }]), undefined);
});

test('stateFromEntries defaults firstVersion for states persisted before it existed', () => {
  const old = { ...newRun('a', MIN, T0) } as Record<string, unknown>;
  delete old.firstVersion;
  const s = stateFromEntries([{ type: 'custom', customType: STATE_ENTRY, data: old }]);
  assert.equal(s?.firstVersion, 1);
  assert.equal(nextVersion(s!), 1);
});

test('lastAssistantText', () => {
  assert.equal(lastAssistantText(undefined), '');
  assert.equal(lastAssistantText([
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'Frage?' }] },
    { role: 'toolResult', content: [] },
  ]), 'Frage?');
  assert.equal(lastAssistantText([{ role: 'assistant', content: 'plain' }]), 'plain');
});

test('isControlInput: bare "go on" words are not feedback', () => {
  for (const t of ['weiter', 'Weiter.', 'mach weiter!', 'Mach weiter', 'ok', 'OK!', 'weiter bitte', 'los', 'continue',
    'weiter machen bitte', 'Weiter machen', 'bitte weiter', 'mach mal weiter', 'weiter so', 're', 'go on', "los geht's", 'weitermachen bitte']) {
    assert.equal(isControlInput(t), true, t);
  }
  for (const t of ['weiter mit Tags', 'ja', 'nein', 'Variante A', 'ok, aber bitte mit Tests', 'Telefonnummern mit Vorwahl',
    'weiter machen, aber mit Prozent = 220', 'rechne 200+10% als 220', 'repl bitte']) {
    assert.equal(isControlInput(t), false, t);
  }
});

test('checkLock: free, own, held, and the three ways a lock turns stale', () => {
  const now = 1_000_000_000;
  const lock = { runId: 'r1', sessionId: 's1', pid: 100, host: 'h', goal: 'G', startedAt: now, heartbeat: now };
  const alive = () => true;
  const dead = () => false;
  assert.deepEqual(checkLock(undefined, { pid: 1, host: 'h' }, now, alive), { kind: 'free' });
  assert.equal(checkLock(lock, { runId: 'r1', pid: 999, host: 'x' }, now, dead).kind, 'own');
  assert.equal(checkLock(lock, { sessionId: 's2', pid: 200, host: 'h' }, now, alive).kind, 'held');
  // same pi process, other session: the old session is no longer running here
  assert.equal(checkLock(lock, { sessionId: 's2', pid: 100, host: 'h' }, now, alive).kind, 'stale');
  // same host, process gone
  assert.equal(checkLock(lock, { sessionId: 's2', pid: 200, host: 'h' }, now, dead).kind, 'stale');
  // other host: pid cannot be checked, only the heartbeat counts
  assert.equal(checkLock(lock, { pid: 200, host: 'other' }, now, dead).kind, 'held');
  const old = checkLock(lock, { pid: 200, host: 'other' }, now + LOCK_STALE_MS + 1, dead);
  assert.equal(old.kind, 'stale');
  assert.match((old as { reason: string }).reason, /kein Lebenszeichen/);
});

test('parseLock ignores garbage', () => {
  assert.equal(parseLock(undefined), undefined);
  assert.equal(parseLock('kaputt'), undefined);
  assert.equal(parseLock('{"runId":1}'), undefined);
  assert.equal(parseLock('{"runId":"r","pid":1,"heartbeat":2}')?.runId, 'r');
});

test('promptSection carries the goal and no-screenshot rules', () => {
  const p = promptSection(newRun('Ziel', 20 * 60_000, 0), 0);
  assert.match(p, /Ziel mit ld_begin \(goal\) nachziehen/);
  assert.match(p, /Keine Bildschirmfotos/);
  const t = promptSection({ ...newRun('Ziel', 20 * 60_000, 0), tdd: true, testCommand: 'npm test' }, 0);
  assert.match(t, /keine erwarteten Werte oder Lösungen/);
  assert.match(t, /FRAGEN nur zu Dingen, die das Ergebnis ändern/);
  assert.match(t, /Immer nur eine Version zur Zeit/);
  assert.match(t, /fragt nie selbst \(kein ask_user_question\)/);
  assert.match(t, /Antworten wörtlich per subagent send/);
  assert.match(t, /Höchstens eine Fragerunde pro Version/);
  assert.match(t, /Nie eine Prüfung umgehen/);
});

test('graceOver only after the grace period of an open run with a sent wrap-up', () => {
  const s = newRun('Z', 5 * 60_000, 0);
  assert.equal(graceOver(s, 10 * WRAPUP_GRACE_MS), false);
  s.wrapupSent = true;
  s.wrapupAt = 1000;
  assert.equal(graceOver(s, 1000 + WRAPUP_GRACE_MS - 1), false);
  assert.equal(graceOver(s, 1000 + WRAPUP_GRACE_MS), true);
  s.done = true;
  assert.equal(graceOver(s, 1000 + WRAPUP_GRACE_MS), false);
  assert.match(wrapupMessage(newRun('Z', 60_000, 0), 0), /nicht weiter debuggen, nicht liefern/);
});

test('reviewRule per mode, shown in the system prompt and status', () => {
  const base = newRun('Ziel', 20 * MIN, 0);
  assert.match(promptSection(base, 0), /Modus: medium\./);
  assert.match(promptSection(base, 0), /nur EIN Review pro Lauf/);
  assert.match(promptSection({ ...base, mode: 'fast' }, 0), /KEIN Reviewer/);
  assert.match(promptSection({ ...base, mode: 'strong', tdd: true }, 0), /Modus: strong \+ TDD\./);
  assert.match(promptSection({ ...base, mode: 'strong' }, 0), /vor JEDEM ld_publish/);
  assert.match(statusText({ ...base, mode: 'fast' }, 0), /\nModus: fast\n/);
  // runs persisted before modes existed count as medium
  const old = { ...base } as Partial<typeof base>;
  delete old.mode;
  assert.match(promptSection(old as typeof base, 0), /Modus: medium/);
});

test('requirement docs: picked from repo paths, listed in prompt and status', () => {
  assert.deepEqual(
    pickSpecDocs(['README.md', 'docs/adr/0002-prozent.md', 'GLOSSARY.md', 'calc.py', 'SPEC.md', 'docs/adr/0001-cli.md', 'docs/adr/x.txt', 'docs/other.md']),
    ['GLOSSARY.md', 'SPEC.md', 'docs/adr/0001-cli.md', 'docs/adr/0002-prozent.md'],
  );
  const many = Array.from({ length: 10 }, (_, i) => `docs/adr/000${i}.md`);
  assert.match(formatSpecDocs(many), /\+ 2 weitere$/);
  const s = { ...newRun('Ziel', 20 * MIN, 0), specDocs: ['GLOSSARY.md', 'docs/adr/0001-cli.md'] };
  assert.match(promptSection(s, 0), /Anforderungen: GLOSSARY\.md, docs\/adr\/0001-cli\.md\. Sie gelten für Plan, Bau, Tests und Review/);
  assert.match(statusText(s, 0), /\nAnforderungen: GLOSSARY\.md, docs\/adr\/0001-cli\.md/);
  assert.doesNotMatch(promptSection(newRun('Ziel', 20 * MIN, 0), 0), /Anforderungen:/);
});

test('renderBoard: header with budget bar, plan checklist, versions newest first, feedback, preview', () => {
  const day = (h: number, m: number) => new Date(2026, 10, 30, h, m).getTime();
  const t0 = day(21, 40);
  assert.deepEqual(renderBoard(undefined, 0), ['LD · kein Lauf', '', 'Starten in pi: /ld <aufgabe> [20m]']);
  const s = { ...newRun('Abfahrtstafel', 20 * MIN, t0, ['v1: Tafel', 'v2: Live-Daten', 'v3: Logo'], 1), mode: 'strong' as const, tdd: true };
  s.versions.push(
    { n: 1, tag: 'ld/v1', summary: 'v1: Tafel mit Live-Daten', commit: 'a', at: day(21, 45), feedbackIncluded: 0, diffstat: '2 files changed, 315 insertions(+), 2 deletions(-)' },
    { n: 2, tag: 'ld/v2', summary: 'Single-Page', commit: 'b', at: day(21, 54), feedbackIncluded: 4, preview: 'open index.html', diffstat: '1 file changed, 13 insertions(+)' },
  );
  s.feedback.push({ at: 1, text: 'Logo vor die Uhr' });
  const l = renderBoard(s, t0 + 7 * MIN, { width: 60 });
  assert.equal(l[0], 'LD · Abfahrtstafel');
  assert.match(l[1], /^strong\+tdd {2}█+░+ {2}13 Min übrig \/ 20 Min$/);
  assert.equal(l[2], '▶ baut v3: Logo');
  assert.deepEqual(l.slice(4, 8), ['Plan', '  ✓ v1 Tafel', '  ✓ v2 Live-Daten', '  ▶ v3 Logo']);
  assert.deepEqual(l.slice(9, 14), [
    'Versionen (2)',
    '  v2 21:54 Single-Page',
    '           +4 Feedback · 1 Datei +13',
    '  v1 21:45 Tafel mit Live-Daten',
    '           2 Dateien +315 −2',
  ]);
  assert.deepEqual(l.slice(15, 17), ['Feedback offen (1)', '  „Logo vor die Uhr“']);
  assert.deepEqual(l.slice(-2), ['Ausprobieren v2', '  open index.html']);
  // narrow panes stay within width (colour off)
  assert.ok(renderBoard({ ...s, goal: 'x'.repeat(300) }, t0, { width: 40 }).every((line) => line.length <= 40));
  // colour codes only when asked for
  assert.equal(renderBoard(s, t0).some((x) => x.includes('\x1b[')), false);
  assert.ok(renderBoard(s, t0, { color: true }).some((x) => x.includes('\x1b[')));
  // finished run: no "baut", Fazit at the end
  const done = { ...s, done: true, endedAt: day(22, 0), fazit: 'fertig' };
  assert.match(renderBoard(done, t0)[1], /beendet 22:00 \/ 20 Min/);
  assert.equal(renderBoard(done, t0).some((x) => x.startsWith('▶')), false);
  assert.deepEqual(renderBoard(done, t0).slice(-2), ['Fazit', '  fertig']);
  assert.equal(currentPlanItem(s), 'v3: Logo');
});

test('renderBoard: earlier runs from tags, all of them, aligned, with dates for other days', () => {
  const now = new Date(2026, 10, 30, 12, 0).getTime();
  const s = newRun('Neu', 20 * MIN, now, [], 11);
  s.versions.push({ n: 11, tag: 'ld/v11', summary: 'v11: OSM', commit: 'c', at: now, feedbackIncluded: 0 });
  const earlier = Array.from({ length: 10 }, (_, i) => ({ n: i + 1, at: new Date(2026, 10, 29, 10, i).getTime(), summary: `v${i + 1}: alt ${i + 1}` }));
  earlier.push({ n: 11, at: now, summary: 'v11: OSM' }); // the current run's tag is not listed twice
  const l = renderBoard(s, now, { earlier });
  const i = l.indexOf('Frühere Läufe (10)');
  assert.ok(i > 0);
  assert.equal(l[i + 1], '  v10 29.11. alt 10');
  assert.equal(l[i + 10], '  v1  29.11. alt 1');
  assert.equal(l.length, i + 11);
  assert.match(renderBoard(s, now, { earlier, earlierMax: 3 }).at(-1) ?? '', /… 7 weitere/);
  // without a run, earlier versions are still shown
  assert.ok(renderBoard(undefined, now, { earlier }).includes('Frühere Läufe (11)'));
});
