import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import liveDelivery from '../src/index.ts';
import { STATE_ENTRY } from '../src/core.ts';

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
};

type Handler = (event: any, ctx: any) => any;

function harness(cwd: string, opts: { confirm?: boolean } = {}) {
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const entries: any[] = [];
  const sentUser: any[] = [];
  const sentMsg: any[] = [];
  const notes: string[] = [];
  const status = new Map<string, string | undefined>();
  let idle = true;
  const ctx = {
    cwd,
    hasUI: true,
    sessionManager: { getBranch: () => entries },
    isIdle: () => idle,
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
  return { pi, ctx, handlers, tools, commands, entries, sentUser, sentMsg, notes, status, emit, tool, command, settle, setIdle: (v: boolean) => { idle = v; } };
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
    assert.deepEqual([...h.tools.keys()].sort(), ['ld_begin', 'ld_done', 'ld_publish', 'ld_status']);
    await h.emit('session_start', { reason: 'startup' });

    // start in a non-repo folder: confirms git init + empty base commit
    await h.command('Todo-CLI in Python 10m');
    assert.equal(spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, env: gitEnv }).status, 0);
    assert.equal(h.sentUser.length, 1);
    assert.match(h.sentUser[0].c, /^\/skill:live-delivery Live-Delivery-Lauf: Todo-CLI in Python/);
    assert.deepEqual(h.sentUser[0].o, { expandPromptTemplates: true });
    assert.match(h.status.get('live-delivery') ?? '', /LD · noch keine Version · 10 Min übrig/);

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
