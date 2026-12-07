import assert from 'node:assert/strict';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { appendFile, readFile, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { AgentEvent } from '@cyborg-harness/contracts';
import { hookSettings } from '../hooks.ts';
import { ID_A, line, rig, until, type Rig } from './kit.ts';

/** Ядро, в котором каталог запуска - репозиторий проекта: `fs.read: workspace` пускает к его worktree. */
async function withProject(): Promise<{ r: Rig; wt: string }> {
  const roots: string[] = [];
  const r = await rig({ os: { roots: () => roots } });
  roots.push(r.cwd);
  const wt = path.join(r.cwd, '.claude', 'worktrees', 'fix');
  mkdirSync(wt, { recursive: true });
  return { r, wt };
}

async function listen(r: Rig, sessionId: string): Promise<{ seen: AgentEvent[]; dispose(): void }> {
  const seen: AgentEvent[] = [];
  const sub = await r.agent.watch(sessionId, (e) => seen.push(e));
  return { seen, dispose: () => sub.dispose() };
}

const journal = (r: Rig, cwd: string) => r.journal(r.cwd, ID_A, line({ type: 'user', entrypoint: 'cli', cwd, message: { content: 'x' } }), undefined, '--claude-worktrees-fix');

describe('FR-8002: продолженная сессия сразу в своём worktree', () => {
  it('cwd из журнала приходит до первого запроса; SessionStart с каталогом запуска его не перетирает, дальнейшая смена доходит', async () => {
    const { r, wt } = await withProject();
    await using _ = r;
    journal(r, wt);
    const spec = await r.agent.launch({ sessionId: 'r1', cwd: r.cwd, resumeId: ID_A });
    const file = spec.env.CYBORG_EVENTS ?? '';
    const live = await listen(r, 'r1');
    await until('cwd из журнала', () => live.seen.length >= 1);
    assert.deepEqual(live.seen, [{ type: 'cwd', cwd: wt }]);
    await appendFile(file, line({ hook_event_name: 'SessionStart', cwd: r.cwd, session_id: ID_A }) + line({ hook_event_name: 'UserPromptSubmit', cwd: wt }));
    await until('запрос', () => live.seen.some((e) => e.type === 'prompt'));
    assert.deepEqual(live.seen, [{ type: 'cwd', cwd: wt }, { type: 'session', resumeId: ID_A }, { type: 'cwd', cwd: wt }, { type: 'prompt' }]);
    live.dispose();
    const again = await listen(r, 'r1');
    await appendFile(file, line({ hook_event_name: 'UserPromptSubmit', cwd: r.cwd }));
    await until('выход из worktree', () => again.seen.some((e) => e.type === 'prompt'));
    assert.deepEqual(again.seen, [{ type: 'cwd', cwd: r.cwd }, { type: 'prompt' }], 'cwd журнала второй раз не объявляется');
    again.dispose();
  });

  it('каталога нет или он вне репозитория - остаётся каталог запуска', async () => {
    const { r, wt } = await withProject();
    await using _ = r;
    let n = 0;
    for (const cwd of [`${wt}-убран`, r.home, r.cwd]) {
      journal(r, cwd);
      const sessionId = `r2-${String(++n)}`;
      const spec = await r.agent.launch({ sessionId, cwd: r.cwd, resumeId: ID_A });
      const live = await listen(r, sessionId);
      await appendFile(spec.env.CYBORG_EVENTS ?? '', line({ hook_event_name: 'UserPromptSubmit', cwd: r.cwd }));
      await until('запрос', () => live.seen.length >= 1);
      assert.deepEqual(live.seen, [{ type: 'prompt' }], cwd);
      live.dispose();
    }
  });
});

describe('файл настроек с хуками', () => {
  // Утверждения теста sessions.test.ts ai-cyborg «файл хуков назван по содержимому»: те же файлы, возраст и проверки.
  it('назван по содержимому - экземпляр другой версии с теми же данными его не затирает; не тронутые неделю чужие удаляются', async () => {
    const names = { legacy: 'claude-hooks.json', stale: 'claude-hooks-aaaaaaaaaaaa.json', fresh: 'claude-hooks-bbbbbbbbbbbb.json' };
    const old = new Date(Date.now() - 7 * 24 * 3600_000 - 60_000);
    await using r = await rig({
      beforeStart: ({ data }) => {
        mkdirSync(data, { recursive: true });
        for (const name of Object.values(names)) writeFileSync(path.join(data, name), '{"hooks":{}}');
        for (const name of [names.legacy, names.stale]) utimesSync(path.join(data, name), old, old);
      },
    });
    const spec = await r.agent.launch({ sessionId: 'h1', cwd: r.cwd });
    const settings = spec.env.CYBORG_SETTINGS ?? '';
    assert.match(path.basename(settings), /^claude-hooks-[0-9a-f]{12}\.json$/);
    assert.deepEqual(JSON.parse(await readFile(settings, 'utf8')), hookSettings());
    assert.equal(await readFile(path.join(r.data, names.legacy), 'utf8'), '{"hooks":{}}');
    await assert.rejects(stat(path.join(r.data, names.stale)));
    await stat(path.join(r.data, names.fresh));
    await utimes(settings, old, old);
    await r.agent.launch({ sessionId: 'h2', cwd: r.cwd });
    assert.ok((await stat(settings)).mtimeMs > old.getTime(), 'запуск сессии освежает свой файл');
  });
});
