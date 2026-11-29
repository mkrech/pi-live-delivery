import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_BUDGET_MS, MAX_IDLE_CONTINUES, STATE_ENTRY, continueMessage, decideSettle, endsWithQuestion, formatDuration,
  LOCK_STALE_MS, WRAPUP_GRACE_MS, checkLock, graceOver, wrapupMessage, currentPlanItem, panelLines, isControlInput, lastAssistantText, newRun, parseLock, nextVersion, parseCommand, parseDuration, promptSection, remainingMs,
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
  assert.deepEqual(parseCommand('Todo-CLI in Python 30m'), { kind: 'start', goal: 'Todo-CLI in Python', budgetMs: 30 * MIN });
  assert.deepEqual(parseCommand('Todo-CLI in Python'), { kind: 'start', goal: 'Todo-CLI in Python', budgetMs: DEFAULT_BUDGET_MS });
  // a single word that looks like a number stays the goal
  assert.deepEqual(parseCommand('2048'), { kind: 'start', goal: '2048', budgetMs: DEFAULT_BUDGET_MS });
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
  for (const t of ['weiter', 'Weiter.', 'mach weiter!', 'Mach weiter', 'ok', 'OK!', 'weiter bitte', 'los', 'continue']) {
    assert.equal(isControlInput(t), true, t);
  }
  for (const t of ['weiter mit Tags', 'ja', 'nein', 'Variante A', 'ok, aber bitte mit Tests', 'Telefonnummern mit Vorwahl']) {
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
});

test('parseCommand: panel toggles or sets', () => {
  assert.deepEqual(parseCommand('panel'), { kind: 'panel', on: undefined });
  assert.deepEqual(parseCommand('panel off'), { kind: 'panel', on: false });
  assert.deepEqual(parseCommand('panel an'), { kind: 'panel', on: true });
});

test('currentPlanItem finds the version being built by its "vN" prefix or position', () => {
  const s = newRun('Z', 20 * 60_000, 0, ['v4: Tafel', 'v5: Live-Daten', 'v6: Logo'], 4);
  assert.equal(currentPlanItem(s), 'v4: Tafel');
  s.versions.push({ n: 4, tag: 'ld/v4', summary: 'x', commit: 'c', at: 0, feedbackIncluded: 0 });
  assert.equal(currentPlanItem(s), 'v5: Live-Daten');
  const plain = newRun('Z', 20 * 60_000, 0, ['Tafel', 'Live-Daten'], 4);
  assert.equal(currentPlanItem(plain), 'Tafel');
  const mismatch = newRun('Z', 20 * 60_000, 0, ['v1: alt'], 7);
  assert.equal(currentPlanItem(mismatch), undefined);
});

test('panelLines: phase, last version, plan line and newest open feedback', () => {
  const s = newRun('Z', 20 * 60_000, 0, ['v1: Tafel', 'v2: Live-Verspätungen und Gleiswechsel gelb'], 1);
  assert.deepEqual(panelLines(s, 0), ['LD  baut v1 · noch keine Version · 20 Min übrig', '    Plan:     v1: Tafel']);
  s.versions.push({ n: 1, tag: 'ld/v1', summary: 'x', commit: 'c', at: new Date(2026, 10, 29, 21, 59).getTime(), feedbackIncluded: 0 });
  s.feedback.push({ at: 1, text: 'Logo oben rechts' }, { at: 2, text: 'Bitte mehr links direkt vor die Uhr' });
  const l = panelLines(s, 7 * 60_000);
  assert.equal(l[0], 'LD  baut v2 · zuletzt v1 (21:59) · 13 Min übrig');
  assert.equal(l[1], '    Plan:     v2: Live-Verspätungen und Gleiswechsel gelb');
  assert.equal(l[2], '    Feedback: „Bitte mehr links direkt vor die Uhr“ (+1 weitere)');
  // long lines are cut to the panel width
  s.feedback.push({ at: 3, text: 'x'.repeat(200) });
  assert.ok(panelLines(s, 0).every((line) => line.length <= 80));
  // wrap-up: no plan line, phase says it is closing
  s.stopRequested = true;
  assert.match(panelLines(s, 0)[0], /^LD  schließt ab nach v1/);
  assert.equal(panelLines(s, 0).some((line) => line.includes('Plan:')), false);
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
