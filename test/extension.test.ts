import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, utimesSync } from 'node:fs';
import { hostname } from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import liveDelivery from '../src/index.ts';
import { STATE_ENTRY } from '../src/core.ts';
import { fakeExtension, touchLater } from './fixtures.ts';

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
};

type Handler = (event: any, ctx: any) => any;

function harness(cwd: string, opts: { confirm?: boolean; sessionId?: string } = {}) {
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const entries: any[] = [];
  const sentUser: any[] = [];
  const sentMsg: any[] = [];
  const names: string[] = [];
  const notes: string[] = [];
  const status = new Map<string, string | undefined>();
  let idle = true;
  const aborts = { count: 0 };
  const ctx = {
    cwd,
    hasUI: true,
    sessionManager: { getBranch: () => entries, getSessionId: () => opts.sessionId ?? 'sess-test' },
    isIdle: () => idle,
    abort: () => { aborts.count++; },
    ui: {
      notify: (m: string) => notes.push(m),
      confirm: async () => opts.confirm ?? true,
      setStatus: (k: string, v: string | undefined) => status.set(k, v),
    },
  };
  const pi: any = {
    on: (ev: string, h: Handler) => { handlers.set(ev, [...(handlers.get(ev) ?? []), h]); return () => {}; },
    registerTool: (t: any) => tools.set(t.name, t),
    registerCommand: (n: string, o: any) => commands.set(n, o),
    appendEntry: (customType: string, data: unknown) => entries.push({ type: 'custom', customType, data: structuredClone(data) }),
    sendUserMessage: (c: unknown, o: unknown) => sentUser.push({ c, o }),
    sendMessage: (m: unknown, o: unknown) => sentMsg.push({ m, o }),
    setSessionName: (n: string) => names.push(n),
    exec: async (command: string, args: string[], o: { cwd: string }) => {
      const r = spawnSync(command, args, { cwd: o.cwd, env: gitEnv, encoding: 'utf8' });
      return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', code: r.status ?? 1, killed: false, truncated: false };
    },
  };
  const emit = async (ev: string, event: any = {}) => {
    let last: any;
    for (const h of handlers.get(ev) ?? []) last = await h({ type: ev, ...event }, ctx);
    return last;
  };
  const tool = async (name: string, params: any) => tools.get(name).execute('id', params, undefined, undefined, ctx);
  const command = async (args: string) => commands.get('ld').handler(args, ctx);
  const settle = (lastText = 'Version fertig.', extra: any = {}) => emit('agent_before_settle', {
    outcome: 'completed', entries: [], continue: false,
    context: { llmMessages: [{ role: 'assistant', content: [{ type: 'text', text: lastText }] }], contextMessages: [], contextEntries: [], pendingMessages: [], canContinue: true },
    ...extra,
  });
  return { pi, ctx, handlers, tools, commands, entries, sentUser, sentMsg, names, aborts, notes, status, emit, tool, command, settle, setIdle: (v: boolean) => { idle = v; } };
}

function withClock<T>(fn: (advance: (ms: number) => void) => Promise<T>): Promise<T> {
  const real = Date.now;
  let t = real();
  Date.now = () => t;
  return fn((ms) => { t += ms; }).finally(() => { Date.now = real; });
}

const MIN = 60_000;

test('full run: /ld start → plan → v1 → continue → feedback → v2 → budget over → wrap-up → closed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ld-ext-'));
  await withClock(async (advance) => {
    const h = harness(dir);
    liveDelivery(h.pi);
    assert.deepEqual([...h.tools.keys()].sort(), ['ld_begin', 'ld_done', 'ld_publish', 'ld_red', 'ld_status']);
    await h.emit('session_start', { reason: 'startup' });

    // start in a non-repo folder: confirms git init + empty base commit
    await h.command('Todo-CLI in Python 10m');
    assert.equal(spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, env: gitEnv }).status, 0);
    assert.equal(h.sentUser.length, 1);
    assert.match(h.sentUser[0].c, /^\/skill:live-delivery Live-Delivery-Lauf: Todo-CLI in Python/);
    assert.deepEqual(h.sentUser[0].o, { expandPromptTemplates: true });
    assert.match(h.status.get('live-delivery') ?? '', /LD · medium · noch keine Version · 10 Min übrig/);

    // system prompt section while active
    const bas = await h.emit('before_agent_start', { systemPrompt: 'BASE', systemPromptOptions: {}, messageType: 'user', prompt: 'x' });
    assert.match(bas.systemPrompt, /^BASE\n\n## Live-Delivery-Lauf \(aktiv\)/);

    const plan = await h.tool('ld_begin', { plan: ['v1: add/list', 'v2: done-Status'] });
    assert.match(plan.content[0].text, /Plan gespeichert \(2 Versionen\)/);

    writeFileSync(join(dir, 'todo.py'), 'print("todo")\n');
    advance(2 * MIN);
    const p1 = await h.tool('ld_publish', { summary: 'add und list', preview: 'python todo.py' });
    assert.match(p1.content[0].text, /^v1 geliefert: ld\/v1/);
    assert.equal(spawnSync('git', ['rev-parse', '-q', '--verify', 'refs/tags/ld/v1'], { cwd: dir, env: gitEnv }).status, 0);

    // agent stops early → continue
    await h.emit('tool_execution_end', {});
    const c1 = await h.settle();
    assert.equal(c1.continue, true);
    const msg = c1.entries.find((e: any) => e.type === 'custom_message');
    assert.match(msg.content, /Restbudget 8 Min/);
    assert.match(msg.content, /v1 – add und list/);

    // a question to the user is not overridden
    assert.equal(await h.settle('Soll ich SQLite nehmen?'), undefined);

    // user feedback while running
    await h.emit('input', { text: 'Bitte mit Prioritäten', source: 'interactive' });
    await h.emit('input', { text: '/ld status', source: 'interactive' });
    await h.emit('input', { text: 'von einer Extension', source: 'extension' });
    await h.emit('input', { text: 'Mach weiter!', source: 'interactive' });
    const st = await h.tool('ld_status', {});
    assert.match(st.content[0].text, /Offenes Feedback:\n  - Bitte mit Prioritäten$/);

    writeFileSync(join(dir, 'todo.py'), 'print("todo mit prio")\n');
    advance(3 * MIN);
    const p2 = await h.tool('ld_publish', { summary: 'Prioritäten' });
    assert.match(p2.content[0].text, /1 Feedback als erledigt markiert/);
    assert.match((await h.tool('ld_status', {})).content[0].text, /Offenes Feedback: keins/);

    // budget over → exactly one wrap-up, then the run closes on settle
    advance(10 * MIN);
    await h.emit('tool_execution_end', {});
    const w = await h.settle();
    assert.equal(w.continue, true);
    assert.match(w.entries.find((e: any) => e.type === 'custom_message').content, /aufgebraucht/);
    assert.equal(await h.settle(), undefined);
    await h.emit('agent_settled', { aborted: false });
    const last = h.entries.filter((e) => e.customType === STATE_ENTRY).at(-1).data;
    assert.equal(last.done, true);
    assert.equal(last.versions.length, 2);
    assert.equal(h.status.get('live-delivery'), undefined);

    // mirror file, and .ld/ is not committed
    assert.equal(existsSync(join(dir, '.ld/state.json')), true);
    const files = spawnSync('git', ['ls-files'], { cwd: dir, env: gitEnv, encoding: 'utf8' }).stdout;
    assert.doesNotMatch(files, /\.ld/);
    assert.match(readFileSync(join(dir, '.git/info/exclude'), 'utf8'), /^\.ld\/$/m);
  });
  rmSync(dir, { recursive: true, force: true });
});

test('ld_done tells the agent to reconcile todos first', async () => {
  const h = harness(mkdtempSync(join(tmpdir(), 'ld-ext-')));
  liveDelivery(h.pi);
  assert.match(h.tools.get('ld_done').description, /reconcile the todo list/);
});

test('ld_done ends the run; no more continues; resume restores state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ld-ext-'));
  spawnSync('git', ['init', '-q'], { cwd: dir, env: gitEnv });
  spawnSync('git', ['commit', '-q', '--allow-empty', '-m', 'base'], { cwd: dir, env: gitEnv });
  const h = harness(dir);
  liveDelivery(h.pi);
  await h.emit('session_start', { reason: 'startup' });
  await h.tool('ld_begin', { goal: 'Spiel', plan: ['v1'], budget: '30m' });
  writeFileSync(join(dir, 'a.txt'), '1');
  await h.tool('ld_publish', { summary: 'eins' });

  // a second extension instance (= pi restart / resume) rebuilds from the same entries
  const h2 = harness(dir);
  h2.entries.push(...h.entries);
  liveDelivery(h2.pi);
  await h2.emit('session_start', { reason: 'resume' });
  assert.match((await h2.tool('ld_status', {})).content[0].text, /Lauf aktiv: Spiel[\s\S]*v1 \(ld\/v1/);

  const done = await h2.tool('ld_done', { fazit: 'fertig' });
  assert.match(done.content[0].text, /Lauf beendet .* 1 Version/);
  assert.equal(await h2.settle(), undefined);
  await assert.rejects(h2.tool('ld_publish', { summary: 'x' }), /Kein aktiver/);
  rmSync(dir, { recursive: true, force: true });
});

test('guards: aborted runs, other continuations, idle loop pause, /ld stop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ld-ext-'));
  spawnSync('git', ['init', '-q'], { cwd: dir, env: gitEnv });
  spawnSync('git', ['commit', '-q', '--allow-empty', '-m', 'base'], { cwd: dir, env: gitEnv });
  const h = harness(dir);
  liveDelivery(h.pi);
  await h.emit('session_start', { reason: 'startup' });
  await h.command('Rechner 30m');

  assert.equal(await h.settle('x', { outcome: 'aborted' }), undefined);
  assert.equal(await h.settle('x', { continue: true }), undefined);

  // idle guard: exactly MAX_IDLE_CONTINUES (2) empty continues, then pause
  assert.equal((await h.settle()).continue, true);
  assert.equal((await h.settle()).continue, true);
  assert.equal(await h.settle(), undefined);
  assert.match(h.notes.at(-1) ?? '', /Auto-Weiter pausiert/);

  // user input revives the loop; a text-only reply to it again gets exactly 2 continues
  await h.emit('input', { text: 'nur Text bitte', source: 'interactive' });
  assert.equal((await h.settle()).continue, true);
  assert.equal((await h.settle()).continue, true);
  assert.equal(await h.settle(), undefined);

  // tool activity keeps the loop going
  await h.emit('input', { text: 'mach weiter', source: 'interactive' });
  for (let i = 0; i < 4; i++) {
    await h.emit('tool_execution_end', {});
    assert.equal((await h.settle()).continue, true);
  }

  // /ld stop while busy → steer message, then nothing more is forced
  h.setIdle(false);
  await h.command('stop');
  assert.equal(h.sentMsg.length, 1);
  assert.deepEqual(h.sentMsg[0].o, { deliverAs: 'steer' });
  assert.match(h.sentMsg[0].m.content, /\/ld stop/);
  assert.equal(await h.settle(), undefined);
  await h.emit('agent_settled', { aborted: false });
  assert.match((await h.tool('ld_status', {})).content[0].text, /^Lauf beendet/);
  rmSync(dir, { recursive: true, force: true });
});

test('/ld versions lists and checks out a worktree; /ld budget; declining git init aborts', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'ld-ext-'));
  const dir = join(parent, 'proj');
  spawnSync('mkdir', ['-p', dir]);
  const no = harness(dir, { confirm: false });
  liveDelivery(no.pi);
  await no.command('X 5m');
  assert.match(no.notes.at(-1) ?? '', /ohne git/);
  assert.equal(no.sentUser.length, 0);

  const h = harness(dir);
  liveDelivery(h.pi);
  await h.command('X 5m');
  writeFileSync(join(dir, 'a.txt'), 'v1');
  await h.tool('ld_publish', { summary: 'eins', preview: 'cat a.txt' });
  await h.command('versions');
  assert.match(h.notes.at(-1) ?? '', /v1  ld\/v1/);
  await h.command('versions 1');
  assert.match(h.notes.at(-1) ?? '', /proj-ld-v1\nVorschau: cd .* && cat a\.txt/);
  assert.equal(readFileSync(join(parent, 'proj-ld-v1', 'a.txt'), 'utf8'), 'v1');
  await h.command('budget 1h');
  assert.match(h.notes.at(-1) ?? '', /Budget jetzt 1 Std 0 Min/);
  await h.command('budget blabla');
  assert.match(h.notes.at(-1) ?? '', /nicht lesbar/);
  rmSync(parent, { recursive: true, force: true });
});

test('a new run continues numbering; /ld versions falls back to older repo tags', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'ld-ext-'));
  const dir = join(parent, 'proj');
  spawnSync('mkdir', ['-p', dir]);
  spawnSync('git', ['init', '-q'], { cwd: dir, env: gitEnv });
  writeFileSync(join(dir, 'a.txt'), 'alt');
  spawnSync('git', ['add', '-A'], { cwd: dir, env: gitEnv });
  spawnSync('git', ['commit', '-q', '-m', 'alter Stand'], { cwd: dir, env: gitEnv });
  spawnSync('git', ['tag', '-a', 'ld/v1', '-m', 'alter Lauf'], { cwd: dir, env: gitEnv });

  const h = harness(dir);
  liveDelivery(h.pi);
  await h.command('Neu 5m');
  assert.match(h.notes.at(-1) ?? '', /schon Versionen bis v1.*startet bei v2/);
  const kickoff = h.sentUser.at(-1)!.c as string;
  assert.match(kickoff, /dieser Lauf beginnt bei v2/);
  assert.match(kickoff, /baue v2 so klein wie möglich/);
  assert.doesNotMatch(kickoff, /baue v1/);
  // a commit made during the run (e.g. a merged builder) still counts towards the first version
  writeFileSync(join(dir, 'b.txt'), 'b');
  spawnSync('git', ['add', '-A'], { cwd: dir, env: gitEnv });
  spawnSync('git', ['commit', '-q', '-m', 'zwischendurch'], { cwd: dir, env: gitEnv });
  writeFileSync(join(dir, 'a.txt'), 'neu');
  const p = await h.tool('ld_publish', { summary: 'zwei' });
  assert.match(p.content[0].text, /^v2 geliefert: ld\/v2/);
  assert.match(p.content[0].text, /2 files changed/);
  assert.equal(spawnSync('git', ['rev-parse', '-q', '--verify', 'refs/tags/ld/v1'], { cwd: dir, env: gitEnv }).status, 0);

  await h.command('versions');
  assert.match(h.notes.at(-1) ?? '', /v2  ld\/v2/);
  assert.match(h.notes.at(-1) ?? '', /Aus früheren Läufen im Repo: v1/);
  await h.command('versions 1');
  assert.match(h.notes.at(-1) ?? '', /v1 \(aus einem früheren Lauf\) liegt in:\n  .*proj-ld-v1/);
  assert.equal(readFileSync(join(parent, 'proj-ld-v1', 'a.txt'), 'utf8'), 'alt');
  await h.command('versions 9');
  assert.match(h.notes.at(-1) ?? '', /v9 gibt es nicht/);
  rmSync(parent, { recursive: true, force: true });
});

test('ld_begin without /ld also starts after existing repo tags', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ld-ext-'));
  spawnSync('git', ['init', '-q'], { cwd: dir, env: gitEnv });
  writeFileSync(join(dir, 'a.txt'), 'alt');
  spawnSync('git', ['add', '-A'], { cwd: dir, env: gitEnv });
  spawnSync('git', ['commit', '-q', '-m', 'base'], { cwd: dir, env: gitEnv });
  spawnSync('git', ['tag', '-a', 'ld/v1', '-m', 'alt'], { cwd: dir, env: gitEnv });
  spawnSync('git', ['tag', '-a', 'ld/v2', '-m', 'alt2'], { cwd: dir, env: gitEnv });
  const h = harness(dir);
  liveDelivery(h.pi);
  await h.emit('session_start', { reason: 'startup' });
  const res = await h.tool('ld_begin', { goal: 'X', plan: ['v3: x'], budget: '10m' });
  assert.match(res.content[0].text, /Nächste: v3/);
  assert.match(res.content[0].text, /schon Versionen bis v2/);
  rmSync(dir, { recursive: true, force: true });
});

test('inside a pier worker the extension registers nothing', () => {
  const h = harness(tmpdir());
  process.env.PI_HERDR_SUBAGENT = '1';
  try {
    liveDelivery(h.pi);
  } finally {
    delete process.env.PI_HERDR_SUBAGENT;
  }
  assert.equal(h.tools.size, 0);
  assert.equal(h.commands.size, 0);
  assert.equal(h.handlers.size, 0);
});

test('budget over while the agent keeps working: wrap-up is steered in once, then the run closes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ld-ext-'));
  spawnSync('git', ['init', '-q'], { cwd: dir, env: gitEnv });
  spawnSync('git', ['commit', '-q', '--allow-empty', '-m', 'base'], { cwd: dir, env: gitEnv });
  await withClock(async (advance) => {
    const h = harness(dir);
    liveDelivery(h.pi);
    await h.emit('session_start', { reason: 'startup' });
    await h.tool('ld_begin', { goal: 'Großes Ziel', plan: ['v1: klein'], budget: '5m' });
    h.setIdle(false);

    // within budget: nothing is steered
    advance(3 * MIN);
    await h.emit('tool_execution_end', {});
    assert.equal(h.sentMsg.length, 0);

    // idle (waiting for the user) past the budget: nothing is steered either
    advance(3 * MIN);
    h.setIdle(true);
    await h.emit('tool_execution_end', {});
    assert.equal(h.sentMsg.length, 0);

    // busy past the budget: exactly one wrap-up as steer
    h.setIdle(false);
    await h.emit('tool_execution_end', {});
    await h.emit('tool_execution_end', {});
    assert.equal(h.sentMsg.length, 1);
    assert.deepEqual(h.sentMsg[0].o, { deliverAs: 'steer' });
    assert.equal(h.sentMsg[0].m.customType, 'ld.wrapup');
    assert.match(h.sentMsg[0].m.content, /aufgebraucht/);
    assert.match(h.status.get('live-delivery') ?? '', /Budget um/);

    // no second wrap-up at settle; the run closes when the agent settles
    assert.equal(await h.settle(), undefined);
    await h.emit('agent_settled', { aborted: false });
    const last = h.entries.filter((e) => e.customType === STATE_ENTRY).at(-1).data;
    assert.equal(last.done, true);
  });
  rmSync(dir, { recursive: true, force: true });
});

function lockedRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ld-lock-'));
  spawnSync('git', ['init', '-q'], { cwd: dir, env: gitEnv });
  spawnSync('git', ['commit', '-q', '--allow-empty', '-m', 'base'], { cwd: dir, env: gitEnv });
  return dir;
}

const readLockFile = (dir: string) => JSON.parse(readFileSync(join(dir, '.ld/lock'), 'utf8'));
const commitCount = (dir: string) => Number(spawnSync('git', ['rev-list', '--count', 'HEAD'], { cwd: dir, env: gitEnv, encoding: 'utf8' }).stdout.trim());

test('lock: a second session in the same repo cannot start a run until the first one ends', async () => {
  const dir = lockedRepo();
  const a = harness(dir, { sessionId: 'sess-a' });
  liveDelivery(a.pi, { pid: process.pid });
  await a.emit('session_start', { reason: 'startup' });
  await a.command('Lauf A 20m');
  assert.equal(readLockFile(dir).sessionId, 'sess-a');
  assert.equal(readLockFile(dir).goal, 'Lauf A');

  // B has uncommitted work of A lying around: it must not even commit a base state
  writeFileSync(join(dir, 'a-halbfertig.txt'), 'wip');
  // a second, live pi process (the parent of this test runner stands in for it)
  const b = harness(dir, { sessionId: 'sess-b' });
  liveDelivery(b.pi, { pid: process.ppid });
  await b.emit('session_start', { reason: 'startup' });
  await b.command('Lauf B 20m');
  assert.match(b.notes.at(-1) ?? '', /läuft schon ein Live-Delivery-Lauf: "Lauf A"/);
  assert.match(b.notes.at(-1) ?? '', /eigenen Worktree/);
  assert.equal(b.sentUser.length, 0);
  assert.equal(commitCount(dir), 1);
  await assert.rejects(b.tool('ld_begin', { goal: 'Lauf B', plan: ['v1'] }), /läuft schon/);

  // A delivers normally, ends, and releases the lock
  const p = await a.tool('ld_publish', { summary: 'eins' });
  assert.match(p.content[0].text, /^v1 geliefert/);
  await a.tool('ld_done', { fazit: 'fertig' });
  assert.equal(existsSync(join(dir, '.ld/lock')), false);

  await b.command('Lauf B 20m');
  assert.equal(b.sentUser.length, 1);
  assert.equal(readLockFile(dir).sessionId, 'sess-b');
  rmSync(dir, { recursive: true, force: true });
});

test('lock: an abandoned lock can be taken over after confirmation', async () => {
  const dir = lockedRepo();
  mkdirSync(join(dir, '.ld'), { recursive: true });
  const dead = { runId: 'ld-alt', sessionId: 'sess-alt', pid: 2_147_483_000, host: hostname(), goal: 'Alter Lauf', startedAt: Date.now(), heartbeat: Date.now() };
  writeFileSync(join(dir, '.ld/lock'), JSON.stringify(dead));

  const no = harness(dir, { sessionId: 'sess-n', confirm: false });
  liveDelivery(no.pi);
  await no.command('Neu 10m');
  assert.match(no.notes.at(-1) ?? '', /Sperre bleibt/);
  assert.equal(readLockFile(dir).runId, 'ld-alt');

  const yes = harness(dir, { sessionId: 'sess-y' });
  liveDelivery(yes.pi);
  await yes.command('Neu 10m');
  assert.equal(yes.sentUser.length, 1);
  assert.equal(readLockFile(dir).sessionId, 'sess-y');
  rmSync(dir, { recursive: true, force: true });
});

test('lock: ld_publish refuses when another run took over the working tree', async () => {
  const dir = lockedRepo();
  const a = harness(dir, { sessionId: 'sess-a' });
  liveDelivery(a.pi);
  await a.command('Lauf A 20m');
  const other = { runId: 'ld-fremd', sessionId: 'sess-x', pid: 1, host: 'anderer-rechner', goal: 'Fremder Lauf', startedAt: Date.now(), heartbeat: Date.now() };
  writeFileSync(join(dir, '.ld/lock'), JSON.stringify(other));
  writeFileSync(join(dir, 'x.txt'), 'x');
  await assert.rejects(a.tool('ld_publish', { summary: 'eins' }), /Nicht geliefert.*Fremder Lauf/);
  assert.notEqual(spawnSync('git', ['rev-parse', '-q', '--verify', 'refs/tags/ld/v1'], { cwd: dir, env: gitEnv }).status, 0);
  // A's own bookkeeping must not overwrite the other run's lock
  await a.emit('input', { text: 'Feedback', source: 'interactive' });
  assert.equal(readLockFile(dir).runId, 'ld-fremd');
  rmSync(dir, { recursive: true, force: true });
});

test('lock: resuming the same run keeps its lock and can publish', async () => {
  const dir = lockedRepo();
  const a = harness(dir, { sessionId: 'sess-a' });
  liveDelivery(a.pi);
  await a.command('Lauf A 20m');
  const runId = readLockFile(dir).runId;
  // new pi process for the same session: same entries, same session id
  const a2 = harness(dir, { sessionId: 'sess-a' });
  a2.entries.push(...a.entries);
  liveDelivery(a2.pi);
  await a2.emit('session_start', { reason: 'resume' });
  writeFileSync(join(dir, 'y.txt'), 'y');
  const p = await a2.tool('ld_publish', { summary: 'nach resume' });
  assert.match(p.content[0].text, /^v1 geliefert/);
  assert.equal(readLockFile(dir).runId, runId);
  rmSync(dir, { recursive: true, force: true });
});

test('loaded version: shown in /ld status; a changed extension asks before starting a run', async () => {
  const ext = fakeExtension('9.9.9');
  const dir = lockedRepo();
  const h = harness(dir, { confirm: false });
  liveDelivery(h.pi, { extensionDir: ext });
  await h.command('status');
  assert.match(h.notes.at(-1) ?? '', /pi-live-delivery 9\.9\.9/);
  assert.doesNotMatch(h.notes.at(-1) ?? '', /geändert/);

  touchLater(join(ext, 'src/index.ts'), 'export const neu = 1;\n');
  await h.command('status');
  assert.match(h.notes.at(-1) ?? '', /⚠ live-delivery wurde geändert/);
  await h.command('Lauf 10m');
  assert.match(h.notes.at(-1) ?? '', /pi neu starten/);
  assert.equal(h.sentUser.length, 0);

  const yes = harness(dir);
  liveDelivery(yes.pi, { extensionDir: ext });
  const t = new Date(Date.now() + 60_000);
  writeFileSync(join(ext, 'src/noch-neuer.ts'), 'export {};\n');
  utimesSync(join(ext, 'src/noch-neuer.ts'), t, t);
  await yes.command('Lauf 10m');
  assert.equal(yes.sentUser.length, 1);
  rmSync(ext, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

test('session is named after the run, so /resume tells it apart from worker sessions', async () => {
  const dir = lockedRepo();
  const h = harness(dir);
  liveDelivery(h.pi);
  await h.command('Abfahrtstafeln für Berlin 20m');
  assert.equal(h.names.at(-1), 'LD · Abfahrtstafeln für Berlin');
  await h.tool('ld_begin', { plan: ['v1'], goal: 'Abfahrtstafeln für Berlin mit DB-Logo oben links und einer sehr langen Beschreibung dazu' });
  assert.match(h.names.at(-1) ?? '', /^LD · Abfahrtstafeln für Berlin mit DB-Logo .*…$/);
  assert.ok((h.names.at(-1) ?? '').length <= 66);
  rmSync(dir, { recursive: true, force: true });
});

test('hard stop: 3 minutes after the wrap-up the run is closed and a busy agent aborted', async () => {
  const dir = lockedRepo();
  await withClock(async (advance) => {
    const h = harness(dir);
    liveDelivery(h.pi);
    await h.command('Rechner 5m');
    h.setIdle(false);
    writeFileSync(join(dir, 'a.txt'), '1');
    await h.tool('ld_publish', { summary: 'eins' });

    advance(6 * MIN);
    await h.emit('tool_execution_end', {});
    assert.equal(h.sentMsg.length, 1);
    assert.match(h.sentMsg[0].m.content, /nicht weiter debuggen/);
    assert.match(h.sentMsg[0].m.content, /subagent interrupt/);
    assert.match(h.sentMsg[0].m.content, /Nach 3 Min bricht live-delivery den Lauf sonst selbst ab/);

    // still debugging within the grace period: nothing happens
    advance(2 * MIN);
    await h.emit('tool_execution_end', {});
    assert.equal(h.aborts.count, 0);
    assert.match((await h.tool('ld_status', {})).content[0].text, /^Lauf aktiv/);

    // grace over: closed, agent aborted, user told
    advance(1 * MIN + 1000);
    await h.emit('tool_execution_end', {});
    assert.equal(h.aborts.count, 1);
    const st = (await h.tool('ld_status', {})).content[0].text;
    assert.match(st, /^Lauf beendet/);
    assert.match(st, /abgebrochen: 3 Min nach der Abschluss-Nachricht/);
    assert.match(h.notes.at(-1) ?? '', /nach der Nachfrist abgebrochen. 1 Version/);
    assert.equal(existsSync(join(dir, '.ld/lock')), false);

    // the abort settles the agent: no continue, no second close
    assert.equal(await h.settle('x', { outcome: 'aborted' }), undefined);
    await h.emit('agent_settled', { aborted: true });
    assert.equal(h.aborts.count, 1);
  });
  rmSync(dir, { recursive: true, force: true });
});

test('hard stop after /ld stop; an idle agent is not aborted, only the run closed', async () => {
  const dir = lockedRepo();
  await withClock(async (advance) => {
    const h = harness(dir);
    liveDelivery(h.pi);
    await h.command('Rechner 30m');
    await h.command('stop');
    advance(3 * MIN + 1000);
    h.setIdle(true);
    await h.emit('tool_execution_end', {});
    assert.equal(h.aborts.count, 0);
    assert.match((await h.tool('ld_status', {})).content[0].text, /^Lauf beendet/);
  });
  rmSync(dir, { recursive: true, force: true });
});

test('/ld budget after the wrap-up reopens the run and clears the grace period', async () => {
  const dir = lockedRepo();
  await withClock(async (advance) => {
    const h = harness(dir);
    liveDelivery(h.pi);
    await h.command('Rechner 5m');
    h.setIdle(false);
    advance(6 * MIN);
    await h.emit('tool_execution_end', {});
    assert.equal(h.sentMsg.length, 1);
    await h.command('budget 20m');
    advance(4 * MIN);
    await h.emit('tool_execution_end', {});
    assert.equal(h.aborts.count, 0);
    assert.match((await h.tool('ld_status', {})).content[0].text, /^Lauf aktiv/);
  });
  rmSync(dir, { recursive: true, force: true });
});

// ── TDD ──────────────────────────────────────────────────────────────────────

/** Repo whose "test suite" checks that every file listed in want.txt exists (green = exit 0). */
function tddRepo(): string {
  const dir = lockedRepo();
  writeFileSync(join(dir, '.gitignore'), '__pycache__/\n');
  spawnSync('git', ['add', '-A'], { cwd: dir, env: gitEnv });
  spawnSync('git', ['commit', '-q', '-m', 'gitignore'], { cwd: dir, env: gitEnv });
  return dir;
}
const TEST_CMD = 'for f in $(cat tests/*.want 2>/dev/null); do test -f "$f" || { echo "FAIL fehlt $f"; exit 1; }; done; echo "alle ok"';

test('TDD: /ld … tdd starts in test-first mode and asks for a test command', async () => {
  const dir = tddRepo();
  const h = harness(dir);
  liveDelivery(h.pi);
  await h.command('Rechner 20m tdd');
  assert.match(h.sentUser[0].c, /TDD-Modus \(Tests zuerst\)/);
  const b = await h.tool('ld_begin', { plan: ['v1: plus'] });
  assert.match(b.content[0].text, /TDD an, aber noch kein testCommand/);
  const b2 = await h.tool('ld_begin', { plan: ['v1: plus'], testCommand: TEST_CMD });
  assert.match(b2.content[0].text, /TDD an, Tests: .*Test-Schreiber für v1/);
  assert.match((await h.tool('ld_status', {})).content[0].text, /TDD: an · Tests: .* · v1: noch kein ld_red/);
  const bas = await h.emit('before_agent_start', { systemPrompt: 'B', systemPromptOptions: {}, messageType: 'user', prompt: 'x' });
  assert.match(bas.systemPrompt, /### TDD-Modus/);
  rmSync(dir, { recursive: true, force: true });
});

test('TDD: red step needs only test files and failing tests; publish needs it and green tests', async () => {
  const dir = tddRepo();
  const h = harness(dir);
  liveDelivery(h.pi);
  await h.command('Rechner 20m tdd');
  await h.tool('ld_begin', { plan: ['v1: plus'], testCommand: TEST_CMD });

  // no red step yet: publish refused
  await assert.rejects(h.tool('ld_publish', { summary: 'zu früh' }), /fehlt der Rot-Schritt/);

  // tests written together with code: red refused
  mkdirSync(join(dir, 'tests'));
  writeFileSync(join(dir, 'tests/plus.want'), 'plus.txt\n');
  writeFileSync(join(dir, 'plus.txt'), 'impl');
  await assert.rejects(h.tool('ld_red', { files: ['tests/'] }), /nur mit Testdateien: außerdem geändert sind plus\.txt/);

  // tests already green (implementation exists): red refused
  await assert.rejects(h.tool('ld_red', { files: ['tests/', 'plus.txt'] }), /schon grün/);

  // proper red: only tests, failing
  rmSync(join(dir, 'plus.txt'));
  mkdirSync(join(dir, '__pycache__'));
  writeFileSync(join(dir, '__pycache__/x.pyc'), 'junk');
  const red = await h.tool('ld_red', { files: ['tests/'], summary: 'plus' });
  assert.match(red.content[0].text, /^v1 rot: 1 Testdatei\(en\) committet/);
  assert.match(red.content[0].text, /FAIL fehlt plus\.txt/);
  assert.match(spawnSync('git', ['log', '-1', '--format=%s'], { cwd: dir, env: gitEnv, encoding: 'utf8' }).stdout, /^ld: v1 rot – plus/);
  await assert.rejects(h.tool('ld_red', { files: ['tests/'] }), /schon rot/);
  assert.match((await h.tool('ld_status', {})).content[0].text, /v1 rot \([0-9a-f]{7}: tests\/plus\.want\)/);

  // still red: publish refused
  await assert.rejects(h.tool('ld_publish', { summary: 'plus' }), /Tests nicht grün.*\n.*FAIL fehlt plus\.txt/s);

  // changing the red tests is refused without a reason
  writeFileSync(join(dir, 'plus.txt'), 'impl');
  writeFileSync(join(dir, 'tests/plus.want'), '');
  await assert.rejects(h.tool('ld_publish', { summary: 'plus' }), /roten Tests wurden geändert \(tests\/plus\.want\)/);
  writeFileSync(join(dir, 'tests/plus.want'), 'plus.txt\n');

  // green: delivered, red commit recorded, red step cleared
  const p = await h.tool('ld_publish', { summary: 'plus' });
  assert.match(p.content[0].text, /^v1 geliefert: ld\/v1 .*Tests grün: alle ok\./);
  const last = h.entries.filter((e) => e.customType === STATE_ENTRY).at(-1).data;
  assert.match(last.versions[0].redCommit, /^[0-9a-f]{40}$/);
  assert.equal(last.red, undefined);
  // the version diff covers the red commit and the implementation
  assert.match(last.versions[0].diffstat, /2 files changed/);

  // next version: no red step → refused; withoutTest delivers with a note (tests must still be green)
  writeFileSync(join(dir, 'README.md'), 'Doku');
  await assert.rejects(h.tool('ld_publish', { summary: 'Doku' }), /v2 fehlt der Rot-Schritt/);
  const p2 = await h.tool('ld_publish', { summary: 'Doku', withoutTest: 'nur Text' });
  assert.match(p2.content[0].text, /^v2 geliefert/);
  const tagMsg = spawnSync('git', ['tag', '-l', '--format=%(contents)', 'ld/v2'], { cwd: dir, env: gitEnv, encoding: 'utf8' }).stdout.trim();
  assert.equal(tagMsg, 'Doku (ohne Test: nur Text)');
  rmSync(dir, { recursive: true, force: true });
});

test('TDD: a changed red test can be delivered with a reason, noted in the summary', async () => {
  const dir = tddRepo();
  const h = harness(dir);
  liveDelivery(h.pi);
  await h.command('Rechner 20m tdd');
  await h.tool('ld_begin', { plan: ['v1'], testCommand: TEST_CMD });
  mkdirSync(join(dir, 'tests'));
  writeFileSync(join(dir, 'tests/a.want'), 'a.txt\nb.txt\n');
  await h.tool('ld_red', { files: ['tests/a.want'] });
  writeFileSync(join(dir, 'a.txt'), 'a');
  writeFileSync(join(dir, 'tests/a.want'), 'a.txt\n');
  const p = await h.tool('ld_publish', { summary: 'a', testChangeReason: 'b.txt war nicht verlangt' });
  assert.match(p.content[0].text, /^v1 geliefert/);
  const tagMsg = spawnSync('git', ['tag', '-l', '--format=%(contents)', 'ld/v1'], { cwd: dir, env: gitEnv, encoding: 'utf8' }).stdout.trim();
  assert.equal(tagMsg, 'a (Tests geändert: b.txt war nicht verlangt)');
  rmSync(dir, { recursive: true, force: true });
});

test('TDD off: ld_red is refused, ld_publish works as before', async () => {
  const dir = tddRepo();
  const h = harness(dir);
  liveDelivery(h.pi);
  await h.command('Rechner 20m');
  await assert.rejects(h.tool('ld_red', { files: ['x'] }), /nur im TDD-Modus/);
  writeFileSync(join(dir, 'x.txt'), 'x');
  assert.match((await h.tool('ld_publish', { summary: 'x' })).content[0].text, /^v1 geliefert/);
  rmSync(dir, { recursive: true, force: true });
});

test('modes: /ld … strong tdd starts with that mode; /ld mode switches mid-run and tells the agent', async () => {
  const dir = lockedRepo();
  const h = harness(dir);
  liveDelivery(h.pi);
  await h.command('Rechner 20m strong tdd');
  assert.match(h.sentUser[0].c, /Modus: strong \+ TDD – Modus strong: vor JEDEM ld_publish/);
  assert.match(h.status.get('live-delivery') ?? '', /^LD · strong\+tdd · noch keine Version/);
  await h.command('mode turbo');
  assert.match(h.notes.at(-1) ?? '', /Modus "turbo" gibt es nicht.*Aktuell: strong/);
  h.setIdle(false);
  await h.command('mode fast');
  assert.match(h.notes.at(-1) ?? '', /Modus jetzt fast/);
  assert.match(h.status.get('live-delivery') ?? '', /^LD · fast\+tdd/);
  assert.deepEqual(h.sentMsg.at(-1).o, { deliverAs: 'steer' });
  assert.match(h.sentMsg.at(-1).m.content, /Modus auf fast.*KEIN Reviewer/);
  assert.match((await h.tool('ld_status', {})).content[0].text, /Modus: fast \+ TDD/);
  rmSync(dir, { recursive: true, force: true });
});

test('modes: default is medium; ld_begin without /ld takes a mode', async () => {
  const dir = lockedRepo();
  const h = harness(dir);
  liveDelivery(h.pi);
  await h.command('Rechner 20m');
  assert.match(h.status.get('live-delivery') ?? '', /^LD · medium ·/);
  await h.tool('ld_done', { fazit: 'x' });
  await h.tool('ld_begin', { goal: 'Neu', plan: ['v1'], mode: 'fast' });
  assert.match((await h.tool('ld_status', {})).content[0].text, /Modus: fast/);
  rmSync(dir, { recursive: true, force: true });
});

test('requirement docs: found at start, named in the kickoff, picked up when written during a run', async () => {
  const dir = lockedRepo();
  writeFileSync(join(dir, 'GLOSSARY.md'), '# Glossar');
  mkdirSync(join(dir, 'docs/adr'), { recursive: true });
  writeFileSync(join(dir, 'docs/adr/0001-prozent.md'), '# 200+10% = 220');
  spawnSync('git', ['add', '-A'], { cwd: dir, env: gitEnv });
  spawnSync('git', ['commit', '-q', '-m', 'docs'], { cwd: dir, env: gitEnv });
  const h = harness(dir);
  liveDelivery(h.pi);
  await h.command('Rechner 20m');
  assert.match(h.sentUser[0].c, /Anforderungen im Repo: GLOSSARY\.md, docs\/adr\/0001-prozent\.md\. Lies sie zuerst/);
  const b = await h.tool('ld_begin', { plan: ['v1'] });
  assert.match(b.content[0].text, /Anforderungen im Repo: GLOSSARY\.md, docs\/adr\/0001-prozent\.md/);
  // a document written during the run shows up in the next system prompt
  writeFileSync(join(dir, 'SPEC.md'), '# Spec');
  const bas = await h.emit('before_agent_start', { systemPrompt: 'B', systemPromptOptions: {}, messageType: 'user', prompt: 'x' });
  assert.match(bas.systemPrompt, /Anforderungen: GLOSSARY\.md, SPEC\.md, docs\/adr\/0001-prozent\.md\./);
  assert.match((await h.tool('ld_status', {})).content[0].text, /Anforderungen: GLOSSARY\.md, SPEC\.md/);
  rmSync(dir, { recursive: true, force: true });
});

test('requirement docs: none in the repo, nothing mentioned', async () => {
  const dir = lockedRepo();
  const h = harness(dir);
  liveDelivery(h.pi);
  await h.command('Rechner 20m');
  assert.doesNotMatch(h.sentUser[0].c, /Anforderungen im Repo/);
  rmSync(dir, { recursive: true, force: true });
});

test('/ld board: outside herdr it tells the command to run by hand', async () => {
  const dir = lockedRepo();
  const saved = { hc: process.env.HC_TERMINAL_ID, herdr: process.env.HERDR_ENV };
  delete process.env.HC_TERMINAL_ID;
  delete process.env.HERDR_ENV;
  try {
    const h = harness(dir);
    liveDelivery(h.pi);
    await h.command('board');
    assert.match(h.notes.at(-1) ?? '', /Weder herdr-core noch herdr erkannt\. Im Terminal neben pi: node .*bin\/ld-status\.ts --watch /);
  } finally {
    if (saved.hc !== undefined) process.env.HC_TERMINAL_ID = saved.hc;
    if (saved.herdr !== undefined) process.env.HERDR_ENV = saved.herdr;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ld-status prints the board from .ld/state.json, also from a subfolder', async () => {
  const dir = lockedRepo();
  const h = harness(dir);
  liveDelivery(h.pi);
  await h.command('Rechner 20m');
  writeFileSync(join(dir, 'a.txt'), '1');
  await h.tool('ld_publish', { summary: 'v1: Grundrechenarten' });
  mkdirSync(join(dir, 'sub'));
  const out = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'bin', 'ld-status.ts'), join(dir, 'sub')], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^LD · Rechner\nmedium {2}[█░]+ {2}20 Min übrig \/ 20 Min\n▶ baut v2/);
  assert.match(out.stdout, /Versionen \(1\)\n  v1 \d\d:\d\d Grundrechenarten\n {11}1 Datei \+1/);
  rmSync(dir, { recursive: true, force: true });
});
