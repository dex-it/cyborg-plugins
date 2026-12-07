// Вид MR и PR как часть плагина trackers (сценарий S7): список и детали на подставных gh и glab через настоящее ядро, фильтры «я», бюджет деталей и пул, права и секрет,
// старт сессии на ревью, доработку и разбор пайплайна на настоящем `sessions` (подставной pty и claude), повторное действие, метки сессии, открытие в браузере.
// Ссылки на утверждения ai-cyborg: mrs.test.ts (разбор и выборка - mrs-service.test.ts рядом), flow.test.ts.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import type { PluginContext, Remote } from '@cyborg-harness/contracts';
import type { SessionsV12 } from '@cyborg-plugins/contracts';
import type { InlinePlugin } from '@cyborg-harness/testing';
import { claudeHome } from '@cyborg-plugins/fixtures';
import { AGENT_DIR, PLUGIN_DIR as SESSIONS_DIR } from '../../../sessions/sessions/test/kit.ts';
import { MR_CHANNELS } from '../mrs.ts';
import { MAX_DETAILED, MR_CONCURRENCY, type Mr, type MrDetailsResult, type MrListResult } from '../mrs-model.ts';
import { mrKey } from '../mrs-model.ts';
import { applyMrDetails } from '../mrs-view-model.ts';
import { PLUGIN_DIR, repo, rig, until, type Rig } from './kit.ts';

const manifest = JSON.parse(readFileSync(path.join(PLUGIN_DIR, 'manifest.json'), 'utf8')) as {
  commands?: Record<string, { args?: string[]; callers?: string }>;
  permissions?: { process?: { program: string; args?: string[]; deny?: string[] }[]; shell?: string[] };
};

const REMOTE = 'git@github.com:acme/demo.git';
const BOTH = { github: true, gitlab: true };

/** Обе фазы выборки, как их складывает вид. */
async function full(t: Rig, projectId: string, filter: string, tracked: unknown[] = [], recheck = false): Promise<MrListResult> {
  const list = (await t.run('trackers.mrs.list', projectId, filter, tracked, recheck)) as MrListResult;
  if (list.detailsId === null) return list;
  return applyMrDetails(list, (await t.run('trackers.mrs.details', list.detailsId, projectId)) as MrDetailsResult | null);
}

describe('FR-2016 / NFR-1001: команды и права вида MR', () => {
  it('каналы ai-cyborg mrs:list, mrs:open, mrs:details заменены командами; каждая объявлена и закрыта чужим плагинам', () => {
    assert.deepEqual(MR_CHANNELS, { 'mrs:list': 'trackers.mrs.list', 'mrs:open': 'trackers.mrs.open', 'mrs:details': 'trackers.mrs.details' });
    for (const command of [...Object.values(MR_CHANNELS), 'trackers.mrs.start', 'trackers.mrs.bound']) {
      assert.ok(manifest.commands?.[command], command);
      assert.notEqual(manifest.commands?.[command]?.callers, 'plugins', `${command} открыта плагинам`);
    }
  });

  it('FR-1016: GraphQL разрешён только правилом с закреплённым словом graphql, изменяющие флаги в нём закрыты; на REST-вызовах `-f` по-прежнему запрещён', () => {
    const rules = manifest.permissions?.process ?? [];
    const graphql = rules.find((r) => r.program === 'glab' && r.args?.[1] === 'graphql');
    assert.deepEqual(graphql?.args, ['api', 'graphql', '--hostname']);
    for (const flag of ['-X', '--method', '-F', '--field', '--raw-field', '--input', '-H', '--header']) assert.ok(graphql?.deny?.includes(flag), flag);
    assert.ok(!graphql?.deny?.includes('-f'), 'graphql передаёт запрос и переменные через -f');
    const rest = rules.find((r) => r.program === 'glab' && r.args?.[1] === '--hostname');
    assert.ok(rest?.deny?.includes('-f'));
    assert.deepEqual(manifest.permissions?.shell, ['http:', 'https:'], 'открываются только http и https: адрес MR всегда https, http - для задач Jira Server без TLS (M-15)');
  });
});

describe('FR-2002 / FR-2003 / NFR-2001: список и детали (сценарий S7)', () => {
  it('GitHub: 30 PR, у каждого пайплайн и апрувы; список приходит до деталей; процессов gh не больше пула', async () => {
    using r = repo({ remote: REMOTE });
    await using t = await rig({ tools: { gh: true, glab: false }, projects: [{ id: 'p1', repos: [r.dir], trackers: BOTH }] });
    const list = (await t.run('trackers.mrs.list', 'p1', 'all', [], false)) as MrListResult;
    assert.equal(list.mrs.length, 30);
    assert.deepEqual(list.mrs[0]?.pipeline, null, 'до деталей «—» не подставляется');
    assert.equal(list.awaiting.length, 30);
    assert.ok(list.detailsId !== null);
    const done = applyMrDetails(list, (await t.run('trackers.mrs.details', list.detailsId, 'p1')) as MrDetailsResult | null);
    assert.ok(done.mrs.every((m) => m.pipeline === 'успешен' && m.approvals === 'апрувов: 1'));
    assert.equal(done.mrs[0]?.url, 'https://github.com/acme/demo/pull/1');
    assert.equal(done.mrs[0]?.sourceBranch, 'feat-1');
    assert.equal(((await t.stats()).peak) <= MR_CONCURRENCY, true, `пик процессов ${(await t.stats()).peak}`);
    assert.equal(await t.run('trackers.mrs.details', list.detailsId, 'p1'), null, 'номер выборки одноразовый');
    t.clean();
  });

  it('NFR-2002: время загрузки на подставных программах - список не дольше 2 с, детали не дольше 3 с (медиана 5 прогонов; печатается)', async (c) => {
    using r = repo({ remote: REMOTE });
    await using t = await rig({ tools: { gh: true, glab: false }, projects: [{ id: 'p1', repos: [r.dir], trackers: BOTH }] });
    await full(t, 'p1', 'all');
    const lists: number[] = [];
    const detail: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const list = (await t.run('trackers.mrs.list', 'p1', 'all', [], false)) as MrListResult;
      lists.push(performance.now() - t0);
      const t1 = performance.now();
      await t.run('trackers.mrs.details', list.detailsId, 'p1');
      detail.push(performance.now() - t1);
    }
    const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[2] as number;
    c.diagnostic(`список ${median(lists).toFixed(0)} мс, детали ${median(detail).toFixed(0)} мс (разброс списка ${Math.min(...lists).toFixed(0)}-${Math.max(...lists).toFixed(0)}, деталей ${Math.min(...detail).toFixed(0)}-${Math.max(...detail).toFixed(0)})`);
    assert.ok(median(lists) < 2000, `список ${median(lists)} мс`);
    assert.ok(median(detail) < 3000, `детали ${median(detail)} мс`);
  });

  it('NFR-2001: детали - у 200 самых свежих PR GitHub, у остальных «—»', async () => {
    using r = repo({ remote: REMOTE });
    await using t = await rig({ tools: { gh: { items: 230 }, glab: false }, projects: [{ id: 'p1', repos: [r.dir], trackers: BOTH }] });
    const done = await full(t, 'p1', 'all');
    assert.equal(done.mrs.length, 230);
    assert.equal(done.mrs.filter((m) => m.pipeline !== null).length, MAX_DETAILED);
    t.clean();
  });

  it('FR-2005: «Author: я» и «Reviewer: я» по логину gh; «Assignee: я» пуст у подставных данных', async () => {
    using r = repo({ remote: REMOTE });
    await using t = await rig({ tools: { gh: true, glab: false }, projects: [{ id: 'p1', repos: [r.dir], trackers: BOTH }] });
    const mine = await full(t, 'p1', 'author');
    assert.deepEqual(mine.mrs.map((m) => m.number % 2), Array(15).fill(1));
    assert.ok(mine.mrs.every((m) => m.own));
    const review = await full(t, 'p1', 'review');
    assert.deepEqual(review.mrs.map((m) => m.number % 2), Array(15).fill(0));
    assert.deepEqual((await full(t, 'p1', 'assigned')).mrs, []);
    t.clean();
  });

  it('FR-2001 / FR-2004: GitLab - список по хосту; детали GraphQL без данных - «—», источник без ошибки; выключенный источник не опрашивается', async () => {
    using r = repo({ remote: 'git@git.corp:acme/demo.git' });
    await using t = await rig({ tools: { gh: false, glab: { host: 'git.corp', items: 4 } }, projects: [{ id: 'p1', repos: [r.dir], trackers: BOTH }] });
    const done = await full(t, 'p1', 'all');
    assert.deepEqual(done.mrs.map((m) => m.number), [1, 2, 3, 4]);
    assert.equal(done.mrs[1]?.url, 'https://git.corp/acme/demo/-/merge_requests/2');
    assert.ok(done.mrs.every((m) => m.pipeline === null && m.approvals === null));
    assert.equal(done.sources.find((s) => s.path)?.error, undefined);
    assert.ok(t.box.log('glab').some((l) => l.startsWith('api graphql --hostname git.corp ')), t.box.log('glab').join('\n'));
    t.clean();
    await using off = await rig({ tools: { gh: false, glab: { host: 'git.corp' } }, projects: [{ id: 'p1', repos: [r.dir], trackers: { github: true, gitlab: false } }] });
    assert.deepEqual((await full(off, 'p1', 'all')).mrs, []);
    assert.deepEqual(off.box.log('glab').filter((l) => l.startsWith('api')), [], 'GitLab выключен - ни одного api-вызова');
  });

  it('FR-2004: gh не вошёл в систему - ошибка источника в ответе, а не падение; неверные аргументы - отказ команды', async () => {
    using r = repo({ remote: REMOTE });
    await using t = await rig({ tools: { gh: false, glab: false }, projects: [{ id: 'p1', repos: [r.dir], trackers: BOTH }] });
    const list = (await t.run('trackers.mrs.list', 'p1', 'all', [], false)) as MrListResult;
    assert.deepEqual(list.mrs, []);
    assert.ok(list.sources.some((s) => s.error), JSON.stringify(list.sources));
    await assert.rejects(t.run('trackers.mrs.list', 'p1', 'mine', [], false), /Некорректные аргументы/);
    await assert.rejects(t.run('trackers.mrs.details', 0, 'p1'), /Некорректные аргументы/);
    await assert.rejects(t.run('trackers.mrs.open', { kind: 'github', host: 'evil.com', path: 'o/r', number: 1 }), /Некорректные аргументы/);
  });

  it('NFR-1001: секрет окружения не попадает в журнал, config, state и журнал плагина при выборке MR', async () => {
    const SECRET = 'ghp_SECRETSECRETSECRETSECRET0123456789';
    using r = repo({ remote: REMOTE });
    await using t = await rig({ tools: { gh: true, glab: false }, env: { GH_TOKEN: SECRET, GITLAB_TOKEN: SECRET }, projects: [{ id: 'p1', repos: [r.dir], trackers: BOTH }] });
    await full(t, 'p1', 'all');
    const everything = JSON.stringify([t.kernel.journal, [...t.config.docs], [...t.state.docs], t.logs, t.box.log('gh')]);
    assert.ok(!everything.includes(SECRET));
    for (const line of t.box.log('gh')) assert.ok(!/(-X|--method|--input|auth token)/.test(line), line);
    t.clean();
  });
});

describe('FR-2011 / FR-2012 / FR-2014: сессия по MR', () => {
  /** trackers поверх настоящих `sessions` и агента `claude`: сессия по MR открывается как у человека, claude - подставной. */
  async function withSessions(extra: Record<string, unknown> = {}, plugins: InlinePlugin[] = []) {
    const r = repo({ remote: REMOTE });
    const home = claudeHome();
    const shell: string[] = [];
    let probe: PluginContext | undefined;
    const probePlugin: InlinePlugin = {
      manifest: { id: 'probe', version: '1.0.0', engines: { cyborg: '^1' }, requires: { 'cyborg.sessions': '^1' } },
      module: { activate: (c: PluginContext) => ((probe = c), undefined) },
    };
    const t = await rig({
      tools: { gh: true, glab: false },
      extra: [AGENT_DIR, SESSIONS_DIR, probePlugin, ...plugins],
      os: { home: home.dir, dataDir: mkdtempSync(path.join(tmpdir(), 'cyborg-trackers-data-')), shell: { openPath: async () => undefined, openExternal: async (url: string) => void shell.push(url) }, ...extra },
      projects: [{ id: 'p1', repos: [r.dir], trackers: BOTH }],
    });
    await t.kernel.waitForJournal({ kind: 'activated', pluginId: 'sessions' });
    await t.kernel.waitForJournal({ kind: 'activated', pluginId: 'probe' });
    const sessions = probe?.contracts.get('cyborg.sessions', 1) as Remote<SessionsV12>;
    return { r, home, t, shell, sessions, [Symbol.asyncDispose]: async () => { await t.kernel[Symbol.asyncDispose](); t.box[Symbol.dispose](); home[Symbol.dispose](); r[Symbol.dispose](); } };
  }
  const startArgs = (t: Rig, ref: object, intent: string, repoDir?: string) => t.run('trackers.mrs.start', 'p1', { mr: ref, intent, title: 'ХИТРОЕ НАЗВАНИЕ' }, ...(repoDir === undefined ? [] : [repoDir]));
  const ghRef = (n: number) => ({ kind: 'github' as const, host: 'github.com', path: 'acme/demo', number: n });
  const prompts = (t: Rig): string[] => t.kernel.pty.procs.map((p) => p.args.filter((a) => a.startsWith('/dex-auto') || a.startsWith('Разбери') || a.startsWith('Пайплайн')).join(' ')).filter(Boolean);

  it('«Ревью» чужого MR: сессия в репозитории проекта с первым сообщением /dex-auto:auto review <ссылка>; название MR в промпт не попадает', async () => {
    await using w = await withSessions();
    await full(w.t, 'p1', 'all');
    const reply = await startArgs(w.t, ghRef(2), 'review');
    assert.equal((reply as { action: string }).action, 'created', JSON.stringify(reply));
    assert.deepEqual(prompts(w.t), ['/dex-auto:auto review https://github.com/acme/demo/pull/2']);
    assert.ok(!JSON.stringify(w.t.kernel.pty.procs.map((p) => p.args)).includes('ХИТРОЕ'));
  });

  it('шаблон даёт `cyborg.prompts`: свой текст уходит в сессию, отказ шаблона - причина без сессии', async () => {
    const own: InlinePlugin = {
      manifest: { id: 'own-prompts', version: '1.0.0', engines: { cyborg: '^1' }, provides: { 'cyborg.prompts': '1.0' } },
      module: {
        activate: (c: PluginContext) =>
          void c.contracts.provide('cyborg.prompts', '1.0', {
            template: async (id) => {
              if (id === 'mr.ci') throw new Error('Промпт «mr.ci»: негоден');
              return '/dex-auto свой {mr_url}';
            },
          }),
      },
    };
    await using w = await withSessions({}, [own]);
    await full(w.t, 'p1', 'all');
    await startArgs(w.t, ghRef(2), 'review');
    assert.deepEqual(prompts(w.t), ['/dex-auto свой https://github.com/acme/demo/pull/2']);
    assert.match(((await startArgs(w.t, ghRef(3), 'ci')) as { error: string }).error, /Промпт «mr\.ci»/);
    assert.equal(w.t.kernel.pty.procs.length, 1);
  });

  it('FR-12013: своя кнопка запуска даёт сессию со своим первым сообщением и меткой MR; выключенная - причина без сессии (ST-12012 AC-7); открытая сессия не удваивается (AC-4)', async () => {
    const launch: InlinePlugin = {
      manifest: { id: 'own-launch', version: '1.0.0', engines: { cyborg: '^1' }, provides: { 'cyborg.launch-buttons': '1.0' } },
      module: {
        activate: (c: PluginContext) =>
          void c.contracts.provide('cyborg.launch-buttons', '1.0', {
            state: async () => ({ buttons: { mr: [{ label: 'Объясни', title: 'Объяснить MR' }], task: [], jira: [] }, hints: {} }),
            template: async (place, label) => {
              if (place !== 'mr' || label !== 'Объясни') throw new Error(`Кнопка «${label}» выключена`);
              return '/dex-auto объясни {mr_url}';
            },
            onChange: () => ({ dispose: () => undefined }),
          }),
      },
    };
    await using w = await withSessions({}, [launch]);
    await full(w.t, 'p1', 'all');
    const state = (await w.t.run('trackers.launch.state')) as { buttons: { mr: { label: string }[] } };
    assert.deepEqual(state.buttons.mr.map((b) => b.label), ['Объясни']);
    const start = (n: number, button: string) => w.t.run('trackers.mrs.start', 'p1', { mr: ghRef(n), intent: 'review', button }) as Promise<{ action?: string; error?: string; sessionId?: string }>;
    assert.match((await start(3, 'Старая')).error ?? '', /выключена/);
    assert.equal(w.t.kernel.pty.procs.length, 0);
    const made = await start(2, 'Объясни');
    assert.equal(made.action, 'created', JSON.stringify(made));
    assert.deepEqual(prompts(w.t), ['/dex-auto объясни https://github.com/acme/demo/pull/2']);
    assert.match((await w.sessions.labels(made.sessionId as string))?.mr?.url ?? '', /pull\/2$/);
    assert.equal((await start(2, 'Объясни')).action, 'switched');
    assert.equal(w.t.kernel.pty.procs.length, 1);
  });

  it('«Доработать» и «CI»: тексты шаблонов mr.rework и mr.ci из ссылки', async () => {
    await using w = await withSessions();
    await full(w.t, 'p1', 'all');
    await startArgs(w.t, ghRef(1), 'rework');
    await startArgs(w.t, ghRef(3), 'ci');
    assert.deepEqual(prompts(w.t), [
      'Разбери замечания к MR https://github.com/acme/demo/pull/1: переключись на его ветку и доработай её по замечаниям ревью.',
      'Пайплайн MR https://github.com/acme/demo/pull/3 упал: найди причину в логах упавших заданий, переключись на ветку MR и исправь её.',
    ]);
  });

  it('FR-2012: повторное действие по тому же MR возвращает к открытой сессии, новая не создаётся', async () => {
    await using w = await withSessions();
    await full(w.t, 'p1', 'all');
    const first = (await startArgs(w.t, ghRef(2), 'review')) as { sessionId: string };
    const again = (await startArgs(w.t, ghRef(2), 'review')) as { action: string; sessionId: string };
    assert.deepEqual([again.action, again.sessionId], ['switched', first.sessionId]);
    assert.equal(w.t.kernel.pty.procs.length, 1);
  });

  it('FR-2013 / FR-2014: метка сессии - «#N название» и «открыт · пайплайн», ключ с проектом; живёт в памяти sessions; вид получает MR с сессией по mrs.bound', async () => {
    await using w = await withSessions();
    const done = await full(w.t, 'p1', 'all');
    const mr = done.mrs.find((m) => m.number === 2) as Mr;
    const first = (await startArgs(w.t, ghRef(2), 'review')) as { sessionId: string };
    const key = `p1\u0000${mr.key}`;
    const labels = await w.sessions.labels(first.sessionId);
    assert.deepEqual(labels?.mr, { key, title: '#2 MR 2', status: 'открыт · успешен', url: 'https://github.com/acme/demo/pull/2' });
    assert.equal(await w.sessions.find('mr', key), first.sessionId);
    assert.equal(await w.sessions.find('task', key), null, 'MR и задача с тем же номером - разные привязки');
    const bound = (await w.t.run('trackers.mrs.bound', 'p1')) as { sessionId: string; key: string; ref: { number: number } }[];
    assert.deepEqual(bound.map((b) => [b.sessionId, b.key, b.ref.number]), [[first.sessionId, mrKey(ghRef(2)), 2]]);
    assert.deepEqual(await w.t.run('trackers.mrs.bound', 'другой'), [], 'чужой проект привязок не видит');
  });

  it('FR-2013: список без ссылок от вида приносит MR с сессией вне фильтра, а пайплайн в заголовке не затирается «—», когда детали не пришли', async () => {
    await using w = await withSessions();
    await full(w.t, 'p1', 'all');
    const first = (await startArgs(w.t, ghRef(2), 'review')) as { sessionId: string };
    // Фильтр «Author: я» не содержит MR №2 (он чужой): строка приходит вне списка, по метке сессии.
    const list = (await w.t.run('trackers.mrs.list', 'p1', 'author', [], false)) as MrListResult;
    assert.ok(!list.mrs.some((m) => m.number === 2));
    const done = applyMrDetails(list, (await w.t.run('trackers.mrs.details', list.detailsId, 'p1')) as MrDetailsResult | null);
    assert.deepEqual(done.tracked.map((m) => [m.number, m.state, m.pipeline]), [[2, 'open', 'успешен']]);
    await until('метка обновлена', async () => (await w.sessions.labels(first.sessionId))?.mr?.status === 'открыт · успешен');
  });

  it('открытие в браузере: адрес строится из проверенной ссылки, только https', async () => {
    await using w = await withSessions();
    assert.deepEqual(await w.t.run('trackers.mrs.open', { ...ghRef(7), title: 'x' }), {});
    assert.deepEqual(w.shell, ['https://github.com/acme/demo/pull/7']);
  });

  it('нет репозитория MR в проекте и неверные аргументы: действие не выполняется, отказ понятен', async () => {
    await using w = await withSessions();
    const alien = { kind: 'github', host: 'github.com', path: 'other/repo', number: 1 };
    assert.deepEqual(await startArgs(w.t, alien, 'review'), { action: 'none' });
    assert.equal(w.t.kernel.pty.procs.length, 0);
    await assert.rejects(startArgs(w.t, ghRef(1), 'merge'), /Некорректные аргументы/);
    await assert.rejects(w.t.run('trackers.mrs.start', 'p1', { mr: ghRef(1), task: ghRef(1), intent: 'review' }), /Некорректные аргументы/);
  });
});

// Репозитории-близнецы проекта: «где открыть MR» - вопрос только тогда, когда remote указывает на трекер MR в нескольких репозиториях.
describe('FR-2011: выбор репозитория', () => {
  it('MR доступен через два репозитория проекта: ответ «menu» с обоими, сессия - в выбранном; чужой каталог не принимается', async () => {
    using a = repo({ remote: REMOTE });
    using b = repo({ remote: REMOTE });
    const home = claudeHome();
    await using t = await rig({
      tools: { gh: true, glab: false },
      extra: [AGENT_DIR, SESSIONS_DIR],
      os: { home: home.dir, dataDir: mkdtempSync(path.join(tmpdir(), 'cyborg-trackers-data-')) },
      projects: [{ id: 'p1', repos: [a.dir, b.dir], trackers: BOTH }],
    });
    await t.kernel.waitForJournal({ kind: 'activated', pluginId: 'sessions' });
    const ref = { kind: 'github', host: 'github.com', path: 'acme/demo', number: 2 };
    const menu = (await t.run('trackers.mrs.start', 'p1', { mr: ref, intent: 'review' })) as { action: string; repos: string[] };
    assert.equal(menu.action, 'menu');
    assert.deepEqual([...menu.repos].sort(), [a.dir, b.dir].sort());
    assert.equal(t.kernel.pty.procs.length, 0);
    assert.equal(((await t.run('trackers.mrs.start', 'p1', { mr: ref, intent: 'review' }, '/etc')) as { action: string }).action, 'menu', 'каталог вне репозиториев MR не принимается');
    const made = (await t.run('trackers.mrs.start', 'p1', { mr: ref, intent: 'review' }, b.dir)) as { action: string };
    assert.equal(made.action, 'created');
    assert.equal(t.kernel.pty.procs.at(-1)?.options.cwd, b.dir);
    home[Symbol.dispose]();
  });
});
