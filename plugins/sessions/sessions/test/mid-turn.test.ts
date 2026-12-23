// Доставка посреди хода (T-30, #115): перенос «SessionManager.say: …» из src/main/sessions.test.ts ai-cyborg 0406ec7 (FR-15005, FR-15007, FR-15008, D-25, D-26)
// на настоящих `agent-claude-code` (`acceptsInput`, `onInput` по файлу хуков) и `sessions` (очередь). Вместо `manager.say` - инструмент send_to_session,
// вместо кода исхода - его ответ модели. Правила удалённой вкладки проверяют тесты `remote-sessions` (признак ввода - у поставщика).
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { SUBMIT_DELAY_MS } from '../input.ts';
import { line, rig, settle, until, UUID_A, type Proc, type Rig } from './kit.ts';
import { mcpOf, type Mcp } from './mcp-kit.ts';

const SENT = 'Сообщение отправлено сессии 2.';
const SENT_WORKING = 'Сообщение отправлено сессии 2: она работает, Claude Code передаст его после текущего вызова инструмента.';
const QUEUED = 'Сообщение сессии 2 в очереди Cyborg: уйдёт, как только она примет ввод.';
const paste = (text: string): string[] => [`\x1b[200~${text}\x1b[201~`, '\r'];
/** Сколько ждать, чтобы утверждать «ничего не записано». */
const quiet = (): Promise<void> => settle(SUBMIT_DELAY_MS + 150);

interface Talk {
  readonly peer: Proc;
  readonly mcp: Mcp;
  push(event: object): Promise<void>;
  say(message: string): Promise<string>;
  info(): Promise<Record<string, unknown>>;
  /** Событие агента дошло до `sessions`: вкладка в названном состоянии. */
  reached(state: string): Promise<void>;
}

/** CC1 пишет, CC2 слушает; CC2 загрузилась (SessionStart). */
async function talk(r: Rig, start = true): Promise<Talk> {
  await r.sessions.create({ cwd: r.repoA });
  const first = r.last();
  await r.armed(first);
  const mcp = await mcpOf(first);
  await r.sessions.create({ cwd: r.repoA });
  const peer = r.last();
  const push = (event: object): Promise<void> => r.hook(peer, event);
  const info = async (): Promise<Record<string, unknown>> => (JSON.parse((await mcp.tool('list_sessions')).text) as Record<string, unknown>[]).find((p) => p.id === 2) ?? {};
  const reached = (state: string): Promise<void> => until(`CC2 ${state}`, async () => (await info()).state === state);
  if (start) {
    await push({ hook_event_name: 'SessionStart', session_id: UUID_A });
    await reached('waiting');
  }
  return { peer, mcp, push, info, reached, say: async (message) => (await mcp.tool('send_to_session', { id: 2, message })).text };
}

const pre = (id: string, tool = 'Bash', agent?: string) => ({ hook_event_name: 'PreToolUse', tool_name: tool, tool_use_id: id, ...(agent !== undefined && { agent_id: agent }) });
const post = (id: string, tool = 'Bash', agent?: string) => ({ hook_event_name: 'PostToolUse', tool_name: tool, tool_use_id: id, ...(agent !== undefined && { agent_id: agent }) });

test('работающей сессии без вызова инструмента - сразу; вызов держит очередь до своего Post*, при открытом вызове Enter не уходит', async () => {
  await using r = await rig();
  const t = await talk(r);
  await t.push({ hook_event_name: 'UserPromptSubmit' });
  await t.reached('working');
  assert.equal(await t.say('первое'), SENT_WORKING);
  assert.deepEqual(t.peer.writes, paste('первое'));
  await t.push(pre('t1'));
  await t.push(pre('t2', 'Read'));
  assert.equal(await t.say('второе'), QUEUED);
  assert.equal((await t.info()).queued, 1);
  await t.push(post('t1'));
  await quiet();
  assert.equal(t.peer.writes.length, 2, 'второй вызов ещё идёт');
  await t.push({ hook_event_name: 'PostToolUseFailure', tool_name: 'Read', tool_use_id: 't2' });
  await until('второе доставлено', () => t.peer.writes.length === 4);
  assert.deepEqual(t.peer.writes.slice(2), paste('второе'));
  await until('очередь пуста', async () => (await t.info()).queued === undefined);
  r.clean();
});

test('вызов субагента держит очередь до его SubagentStop, внешние REPL, Poll и Agent - нет', async () => {
  await using r = await rig();
  const t = await talk(r);
  await t.push({ hook_event_name: 'UserPromptSubmit' });
  await t.reached('working');
  for (const [n, tool] of ['REPL', 'Poll', 'Agent'].entries()) await t.push(pre(`c${String(n)}`, tool));
  assert.equal(await t.say('первое'), SENT_WORKING);
  await t.push(pre('repl_1'));
  assert.equal(await t.say('второе'), QUEUED, 'вызов внутри REPL');
  await t.push(post('repl_1'));
  await until('второе доставлено', () => t.peer.writes.length === 4);
  await t.push(pre('s1', 'Bash', 'sub'));
  assert.equal(await t.say('третье'), QUEUED, 'запрос разрешения субагента - в том же TUI');
  await t.push({ hook_event_name: 'SubagentStop', agent_id: 'other' });
  await quiet();
  assert.equal(t.peer.writes.length, 4);
  // SubagentStop события агента не даёт: очередь будит `onInput` поставщика.
  await t.push({ hook_event_name: 'SubagentStop', agent_id: 'sub' });
  await until('третье доставлено', () => t.peer.writes.length === 6);
  assert.deepEqual(t.peer.writes.slice(4), paste('третье'));
  r.clean();
});

test('вызов без Post* снимает Stop, а не UserPromptSubmit; пауза до фоновой задачи принимает ввод; вызов фонового субагента - только Stop без фоновых задач', async () => {
  await using r = await rig();
  const t = await talk(r);
  await t.push({ hook_event_name: 'UserPromptSubmit' });
  await t.reached('working');
  await t.push(pre('denied'));
  assert.equal(await t.say('первое'), QUEUED);
  await t.push({ hook_event_name: 'UserPromptSubmit' });
  await quiet();
  assert.deepEqual(t.peer.writes, [], 'UserPromptSubmit фоновой задачи посреди вызова не открывает ввод');
  await t.push({ hook_event_name: 'Stop', background_tasks: [{ id: 'b1' }] });
  await until('пауза до фоновой задачи принимает ввод', () => t.peer.writes.length === 2);
  assert.deepEqual(t.peer.writes, paste('первое'));
  // Пауза остаётся working: соседку без force не закрывают.
  assert.equal((await t.info()).state, 'working');
  assert.match((await t.mcp.tool('close_session', { id: 2 })).text, /работает.*force: true/);
  await t.push(pre('bg1', 'Bash', 'bg'));
  assert.equal(await t.say('второе'), QUEUED);
  await t.push({ hook_event_name: 'UserPromptSubmit' });
  await quiet();
  assert.equal(t.peer.writes.length, 2, 'фоновый субагент работает дальше');
  await t.push({ hook_event_name: 'Stop' });
  await until('второе доставлено', () => t.peer.writes.length === 4);
  assert.deepEqual(t.peer.writes.slice(2), paste('второе'));
  r.clean();
});

test('ждущей - вставкой и Enter сразу, без тишины; в паузе без вызовов - тоже; на запросе разрешения - отказ без записи', async () => {
  await using r = await rig();
  const t = await talk(r);
  assert.equal(await t.say('две\nстроки'), SENT);
  assert.deepEqual(t.peer.writes, paste('две\nстроки'));
  await t.push({ hook_event_name: 'Stop', session_crons: [{ id: 'c' }] });
  await t.reached('working');
  assert.equal(await t.say('в паузе'), SENT, 'пауза до пробуждения принимает ввод');
  await t.push(pre('t1'));
  await t.push({ hook_event_name: 'Notification', notification_type: 'permission_prompt' });
  await t.reached('asking');
  assert.match(await t.say('x'), /Просит разрешение/);
  await quiet();
  assert.equal(t.peer.writes.length, 4, 'в диалог не ушло ничего');
  r.clean();
});

test('вызов начат между вставкой и Enter - Enter ждёт его конца, следующее сообщение - за ним', async () => {
  await using r = await rig();
  const t = await talk(r);
  await t.push({ hook_event_name: 'UserPromptSubmit' });
  await t.reached('working');
  // Хук дописывается в тот же миг, что и вставка, не позже: так на нагруженной машине вызов не опоздает к Enter. Наблюдатель файла ещё не сработал,
  // а Enter всё равно видит вызов, потому что поставщика спрашивают перед ним.
  const writes = t.peer.writes as string[];
  Object.defineProperty(writes, 'push', {
    configurable: true,
    value: (data: string): number => {
      if (writes.length === 0) appendFileSync(t.peer.options.env.CYBORG_EVENTS ?? '', line(pre('t1')));
      return Array.prototype.push.call(writes, data);
    },
  });
  assert.equal(await t.say('x'), QUEUED);
  assert.deepEqual(t.peer.writes, ['\x1b[200~x\x1b[201~']);
  assert.equal((await t.info()).queued, 1);
  assert.equal(await t.say('y'), QUEUED);
  await quiet();
  assert.equal(t.peer.writes.length, 1, 'при открытом вызове Enter не уходит');
  await t.push(post('t1'));
  await until('оба доставлены', () => t.peer.writes.length === 4);
  assert.deepEqual(t.peer.writes, ['\x1b[200~x\x1b[201~', '\r', ...paste('y')]);
  r.clean();
});

test('сообщение во время отправки другого ждёт в очереди, вставки не перемешиваются', async () => {
  await using r = await rig();
  const t = await talk(r);
  const first = t.say('первое');
  await until('вставка первого', () => t.peer.writes.length === 1);
  assert.equal(await t.say('второе'), QUEUED);
  assert.equal(await first, SENT);
  await until('второе доставлено', () => t.peer.writes.length === 4);
  assert.deepEqual(t.peer.writes, [...paste('первое'), ...paste('второе')]);
  r.clean();
});

test('чем занята соседка: task и last_request из запросов, title и постановка - из журнала разговора; служебная разметка запросом не считается', async () => {
  await using r = await rig();
  const t = await talk(r, false);
  await t.push({ hook_event_name: 'SessionStart', session_id: UUID_A });
  await t.push({ hook_event_name: 'UserPromptSubmit', prompt: 'почини\n  дерево' });
  await t.push({ hook_event_name: 'UserPromptSubmit', prompt: '<task-notification>x</task-notification>' });
  await t.push({ hook_event_name: 'UserPromptSubmit', prompt: `и тесты ${'я'.repeat(400)}` });
  await until('последний запрос виден', async () => String((await t.info()).last_request).startsWith('и тесты'));
  const before = await t.info();
  assert.equal(before.task, 'почини дерево');
  assert.equal(String(before.last_request).length, 300, 'запрос обрезан до 300 знаков с «…»');
  assert.equal('title' in before, false, 'названия, пока Claude Code его не дал, нет');

  const journal = path.join(r.journalDir(r.repoA), `${UUID_A}.jsonl`);
  await mkdir(path.dirname(journal), { recursive: true });
  await writeFile(journal, line({ type: 'user', message: { content: 'исходная задача' } }) + line({ type: 'ai-title', aiTitle: 'Дерево файлов' }));
  await t.push({ hook_event_name: 'Stop' });
  await until('название из журнала', async () => (await t.info()).title === 'Дерево файлов');
  assert.equal((await t.info()).task, 'исходная задача');
  const brief = JSON.parse((await t.mcp.tool('list_sessions', { detail: 'brief' })).text) as Record<string, unknown>[];
  assert.equal(brief.find((p) => p.id === 2)?.title, 'Дерево файлов', 'без номера задачи brief называет разговор');
  // Текст запросов остаётся в памяти: в журнале плагина, ядра и документах вкладок его нет (cyborg.agent 1.2).
  for (const seen of [r.logs.join('\n'), JSON.stringify(r.kernel.journal), JSON.stringify(r.kernel.documents)]) assert.ok(!seen.includes('почини') && !seen.includes('и тесты'));
  r.clean();
});
