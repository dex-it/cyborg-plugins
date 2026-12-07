// FR-15012 и FR-12014 насквозь: настоящие `sessions` (сервер MCP, полоса) и `command-buttons` (инструменты кнопок). Локальная и удалённая сессии
// зовут инструменты по HTTP, уведомление с «Отменить» видно у полосы только вызвавшей сессии. Проектов с файлом проекта здесь нет: слой проекта проверяет
// `command-buttons/test/project.test.ts`.
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import type { SessionsV13 } from '@cyborg-plugins/contracts';
import type { Remote } from '@cyborg-harness/contracts';
import type { BarView } from '../bar.ts';
import { rig, until, type Rig } from './kit.ts';
import { mcpOf, type Mcp } from './mcp-kit.ts';

const BUTTONS_DIR = path.resolve(import.meta.dirname, '..', '..', '..', 'workbench', 'command-buttons');
const TOKEN = 'B'.repeat(43);
const SID = '01234567-89ab-cdef-0123-456789abcdef';
const NAMES = ['list_buttons', 'add_button', 'update_button', 'disable_button'];

async function rpc(mcp: Mcp, token: string, method: string, params: unknown = {}): Promise<any> {
  const res = await fetch(mcp.url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return ((await res.json()) as { result: unknown }).result;
}

async function open(r: Rig): Promise<{ sessionId: string; mcp: Mcp }> {
  const { sessionId } = await r.sessions.create({ cwd: r.repoA });
  const proc = r.last();
  await r.armed(proc);
  return { sessionId, mcp: await mcpOf(proc) };
}

const barOf = async (r: Rig, sessionId: string): Promise<BarView> => (await r.run('sessions.bar', sessionId)) as BarView;

test('инструменты кнопок у локальной и удалённой сессии: запись, отказ с причиной, уведомление у вызвавшей и «Отменить»', async () => {
  await using r = await rig({ extra: [BUTTONS_DIR] });
  const local = await open(r);
  const remote = await open(r);
  await (r.probe.contracts.get('cyborg.sessions', 1) as Remote<SessionsV13>).adoptRemote(remote.sessionId, { host: 'dev1', sid: SID, token: TOKEN });
  const callers = [
    { name: 'локальная', sessionId: local.sessionId, token: local.mcp.token, mcp: local.mcp, other: remote.sessionId, label: 'Локальная' },
    { name: 'удалённая', sessionId: remote.sessionId, token: TOKEN, mcp: remote.mcp, other: local.sessionId, label: 'Удалённая' },
  ];
  for (const caller of callers) {
    const call = async (name: string, args: unknown): Promise<{ text: string; isError: boolean }> => {
      const result = await rpc(caller.mcp, caller.token, 'tools/call', { name, arguments: args });
      return { text: result.content[0].text, isError: result.isError === true };
    };
    const names = (await rpc(caller.mcp, caller.token, 'tools/list')).tools.map((t: { name: string }) => t.name);
    assert.deepEqual(names.filter((n: string) => NAMES.includes(n)), NAMES, caller.name);

    const refused = await call('add_button', { label: caller.label, text: 'сделай' });
    assert.deepEqual(refused, { text: `«${caller.label}», layer: Проект не выбран`, isError: true }, caller.name);
    assert.deepEqual(await call('add_button', { label: caller.label, text: 'сделай', layer: 'all' }), { text: `Кнопка «${caller.label}» добавлена во всех проектах.`, isError: false });
    assert.deepEqual(await call('update_button', { label: caller.label, description: 'подсказка', layer: 'all' }), { text: `Кнопка «${caller.label}» изменена во всех проектах.`, isError: false });
    assert.deepEqual(await call('disable_button', { label: caller.label, layer: 'all' }), { text: `Кнопка «${caller.label}» выключена во всех проектах.`, isError: false });
    const listed = JSON.parse((await call('list_buttons', {})).text) as { bar: { label: string; disabled?: boolean }[] };
    assert.equal(listed.bar.find((b) => b.label === caller.label)?.disabled, true);

    const view = await barOf(r, caller.sessionId);
    assert.deepEqual(view.notices.map((n) => n.text), [`Сессия выключила кнопку «${caller.label}»`], caller.name);
    assert.ok(!(await barOf(r, caller.other)).notices.some((n) => n.text.includes(`«${caller.label}»`)), 'уведомление только у вызвавшей');
    const undo = view.notices[0]!.actions!.find((a) => a.label === 'Отменить')!;
    await r.run('sessions.bar-press', 'command-buttons', caller.sessionId, undo.id);
    await until('кнопка вернулась', async () => (await barOf(r, caller.sessionId)).items.some((i) => i.label === caller.label));
  }
  // Пометка «новая» снимается наведением на кнопку.
  assert.equal((await barOf(r, local.sessionId)).items.find((i) => i.label === 'Локальная')?.fresh, true);
  await r.run('sessions.bar-seen', 'command-buttons', 'Локальная');
  assert.equal((await barOf(r, local.sessionId)).items.find((i) => i.label === 'Локальная')?.fresh, undefined);
});
