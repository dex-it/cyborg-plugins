// Вопрос по выделенному в терминале (T-34): выделение и Shift открывают окно, ответ приходит от подставного мода по настоящему серверу сессии,
// Esc возвращает фокус в терминал, чужой токен получает 401. Живой мод Claude Code проверен отдельно (описание PR).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { FakeElement, until } from './dom.ts';
import { rig, type Proc, type Rig } from './kit.ts';
import { mcpOf } from './mcp-kit.ts';
import { mounted, type Mounted } from './ui-kit.ts';

interface Mod {
  post(route: 'next' | 'answer', body: unknown, token?: string): Promise<{ status: number; json(): Promise<unknown> }>;
}

async function modOf(proc: Proc): Promise<Mod> {
  const mcp = await mcpOf(proc);
  const own = String(proc.options.env.CYBORG_MCP_TOKEN);
  const base = mcp.url.replace(/\/mcp$/, '/side');
  return { post: (route, body, token = own) => fetch(`${base}/${route}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) };
}

async function opened(r: Rig, m: Mounted): Promise<{ host: FakeElement; dialog: () => FakeElement | undefined; shift: () => void }> {
  await r.run('sessions.create', { cwd: r.repoA, addDirs: [] });
  await until(() => m.ui.terms.length === 1, 'терминал вкладки');
  const host = m.root.byClass('term-host')[0] as FakeElement;
  return {
    host,
    dialog: () => m.root.byClass('side-dialog')[0],
    shift: () => {
      const key = { key: 'Shift', ctrlKey: false, altKey: false, metaKey: false };
      host.fire('keydown', { ...key });
      host.fire('keyup', { ...key });
    },
  };
}

const textOf = (root: FakeElement, name: string): string[] => root.byClass(name).map((e) => e.textContent);

describe('вопрос по выделенному в терминале', () => {
  it('сессия получает мод cyborg-ask отдельным плагином Claude Code', async () => {
    await using r = await rig();
    await r.run('sessions.create', { cwd: r.repoA, addDirs: [] });
    // Свои каталоги `sessions`, а не мод агента `cyborg-limits`.
    const dirs = r.last().args.filter((a) => a.startsWith('--plugin-dir=') && !a.includes('/agent-claude-code/')).map((a) => a.slice('--plugin-dir='.length));
    assert.equal(dirs.length, 2);
    assert.equal(dirs[1], `${dirs[0] ?? ''}/mods/cyborg-ask`);
    const manifest = JSON.parse(await readFile(path.join(dirs[1] ?? '', '.claude-plugin', 'plugin.json'), 'utf8')) as { name: string };
    assert.equal(manifest.name, 'cyborg-ask');
    assert.match(await readFile(path.join(dirs[1] ?? '', 'hooks', 'ask.ts'), 'utf8'), /\$\.model\.fork/);
  });

  it('выделение и Shift открывают окно, ответ приходит от мода, уточнение несёт прошлый ответ, Esc возвращает фокус в терминал; чужой токен - 401', async () => {
    await using r = await rig();
    await mounted(r, async (m) => {
      const s = await opened(r, m);
      const mod = await modOf(r.last());
      assert.equal((await mod.post('next', {}, 'wrong-token')).status, 401);
      s.shift();
      assert.equal(s.dialog(), undefined, 'без выделения Shift окно не открывает');
      const polled = mod.post('next', {});
      await new Promise((resolve) => setTimeout(resolve, 50));
      (m.ui.terms[0] as { selected: string }).selected = 'error TS2345';
      s.shift();
      await until(() => s.dialog()?.hidden === false, 'окно открыто');
      assert.deepEqual(textOf(m.root, 'side-fragment'), ['error TS2345']);
      const asked = await polled;
      assert.equal(asked.status, 200);
      const ask = (await asked.json()) as { id: string; prompt: string };
      assert.match(ask.prompt, /<fragment>\nerror TS2345\n<\/fragment>/);
      assert.equal((await mod.post('answer', { id: ask.id, isAnswered: true, text: 'это ошибка типов', ms: 1200, usage: { output_tokens: 5 } })).status, 204);
      await until(() => textOf(m.root, 'side-answer')[0] === 'это ошибка типов', 'ответ в окне');
      assert.match(textOf(m.root, 'side-usage')[0] ?? '', /ответ 5 · 1,2 с/);
      const input = m.root.byClass('side-input')[0] as FakeElement;
      input.value = 'а как чинить?';
      const second = mod.post('next', {});
      input.fire('keydown', { key: 'Enter', shiftKey: false });
      const follow = (await (await second).json()) as { id: string; prompt: string };
      assert.match(follow.prompt, /Ответ: это ошибка типов/);
      assert.ok(follow.prompt.endsWith('Вопрос: а как чинить?'));
      const focused = m.ui.terms[0]?.focused ?? 0;
      (s.dialog() as FakeElement).fire('keydown', { key: 'Escape' });
      assert.equal(s.dialog()?.hidden, true);
      assert.equal(m.ui.terms[0]?.focused, focused + 1, 'фокус вернулся в терминал');
      await mod.post('answer', { id: follow.id, isAnswered: true, text: 'поздний' });
    });
  });

  it('без мода окно говорит об этом; выделение самой программы берётся из её копии (OSC 52) или из буфера', async () => {
    let clip = '';
    await using r = await rig({ os: { clipboard: { readText: () => clip, writeText: (text: string) => void (clip = text) } } });
    await mounted(r, async (m) => {
      const s = await opened(r, m);
      m.ui.terms[0]?.hooks.programCopied?.('выделил Claude');
      s.shift();
      await until(() => textOf(m.root, 'side-answer').some((t) => t.includes('cyborg-ask')), 'причина названа');
      assert.deepEqual(textOf(m.root, 'side-fragment'), ['выделил Claude']);
      // протяжка мышью без выделения в xterm и без OSC 52: текст берётся из системного буфера
      await r.run('sessions.copy', 'из буфера');
      s.host.fire('mousedown', { clientX: 0, clientY: 0 });
      s.host.fire('mouseup', { clientX: 80, clientY: 0 });
      s.shift();
      await until(() => textOf(m.root, 'side-fragment')[0] === 'из буфера', 'фрагмент из буфера');
    });
  });

  it('выход сессии закрывает её вопрос причиной', async () => {
    await using r = await rig();
    await mounted(r, async (m) => {
      const s = await opened(r, m);
      const mod = await modOf(r.last());
      const polled = mod.post('next', {});
      await new Promise((resolve) => setTimeout(resolve, 50));
      (m.ui.terms[0] as { selected: string }).selected = 'x';
      s.shift();
      await polled;
      r.last().exit(0);
      await until(() => textOf(m.root, 'side-answer')[0] === 'Сессия завершилась.', 'причина');
    });
  });
});
