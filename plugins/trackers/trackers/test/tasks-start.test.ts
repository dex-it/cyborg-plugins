// Старт сессии по задаче без ядра: решение «Начать» (FR-1011, FR-1013), первое сообщение (FR-1012), заголовок вкладки (FR-1014), привязка в памяти sessions (FR-1015), задачи сессий в выборке.
// ai-cyborg проверял это через TaskSessionRegistry, StartGuard, decideStart (flow.test.ts), taskPrompt (trackers.test.ts) и sessionLabel (model.test.ts); здесь то же на подставном `sessions` 1.2.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Remote } from '@cyborg-harness/contracts';
import type { SessionBinding, SessionBindingKind, SessionCreateRequest, SessionLabels, SessionLabelsPatch, SessionsV12 } from '@cyborg-plugins/contracts';
import { bindingKey, StartGuard } from '../binding.ts';
import { DEFAULT_PROMPTS } from '../prompts.ts';
import { taskKey, taskUrl, type TaskRef } from '../refs.ts';
import { applyStatuses, bindingOf, boundTasks, liveKeys, refFromUrl, startTask, TaskIndex, trackedOf, type KnownTask, type StartDeps } from '../tasks-start.ts';

const REPO_A = '/w/a';
const REPO_B = '/w/b';

interface Created {
  readonly request: SessionCreateRequest;
  readonly id: string;
}

/** Подставной `sessions` 1.2: create, find, labels, setLabels, list, reveal по правилам контракта (объект трекера - у одной живой сессии). */
function fakeSessions() {
  const labels = new Map<string, SessionLabels>();
  const exited = new Set<string>();
  const created: Created[] = [];
  const revealed: string[] = [];
  let next = 0;
  const api = {
    create: async (request: SessionCreateRequest) => {
      const id = `s${++next}`;
      created.push({ request, id });
      if (request.labels) labels.set(id, request.labels);
      return { sessionId: id, title: 'CC' };
    },
    reveal: async (id: string) => void revealed.push(id),
    list: async () => [...labels.keys()].map((id) => ({ id, title: id, cwd: REPO_A })),
    labels: async (id: string) => (exited.has(id) ? {} : (labels.get(id) ?? null)),
    setLabels: async (id: string, patch: SessionLabelsPatch) => {
      const own = { ...(labels.get(id) ?? {}) } as Record<string, SessionBinding | undefined>;
      for (const kind of ['task', 'mr'] as SessionBindingKind[]) {
        const change = patch[kind];
        if (change === undefined) continue;
        if (change === null) delete own[kind];
        else own[kind] = change;
      }
      labels.set(id, own);
      return own;
    },
    find: async (kind: SessionBindingKind, key: string) => [...labels].find(([id, l]) => !exited.has(id) && l[kind]?.key === key)?.[0] ?? null,
  };
  return { sessions: api as unknown as Remote<SessionsV12>, labels, exited, created, revealed };
}

const task = (n: number, over: Partial<KnownTask> = {}): KnownTask => {
  const ref: TaskRef = { kind: 'github', host: 'github.com', path: 'acme/demo', number: n };
  return { ...ref, key: taskKey(ref), title: `Задача ${n}`, state: 'open', workflow: [], url: taskUrl(ref), repos: [REPO_A], ...over };
};
const refOf = (t: KnownTask): TaskRef => ({ kind: t.kind, host: t.host, path: t.path, number: t.number });

function setup(tasks: KnownTask[], repos: string[] = [REPO_A, REPO_B], projectId = 'p1') {
  const fake = fakeSessions();
  const index = new TaskIndex();
  index.remember(projectId, { tasks: tasks as never, tracked: [] });
  const deps: StartDeps = {
    sessions: () => fake.sessions,
    project: async (id) => (id === projectId ? { id, repos } : undefined),
    index,
    guard: new StartGuard(),
  };
  return { ...fake, deps, index };
}

describe('FR-1011: «Начать» в репозитории задачи', () => {
  it('один репозиторий задачи: сессия создана в нём, остальные репозитории проекта - addDirs', async () => {
    const t = setup([task(3)]);
    const out = await startTask(t.deps, 'p1', refOf(task(3)));
    assert.deepEqual(out, { action: 'created', sessionId: 's1', repo: REPO_A });
    assert.equal(t.created[0]?.request.cwd, REPO_A);
    assert.deepEqual(t.created[0]?.request.addDirs, [REPO_B]);
  });

  it('несколько репозиториев задачи: вид получает выбор, ответ с repo создаёт сессию там; чужой репозиторий - отказ', async () => {
    const t = setup([task(3, { repos: [REPO_A, REPO_B, '/w/elsewhere'] })]);
    assert.deepEqual(await startTask(t.deps, 'p1', refOf(task(3))), { action: 'menu', repos: [REPO_A, REPO_B] });
    assert.equal(t.created.length, 0, 'до ответа сессии нет');
    await assert.rejects(() => startTask(t.deps, 'p1', refOf(task(3)), '/w/elsewhere'), /репозиторий не из тех/);
    assert.deepEqual(await startTask(t.deps, 'p1', refOf(task(3)), REPO_B), { action: 'created', sessionId: 's1', repo: REPO_B });
    assert.equal(t.created[0]?.request.cwd, REPO_B);
    assert.deepEqual(t.created[0]?.request.addDirs, [REPO_A]);
  });

  it('remote задачи не входит в репозитории проекта: сессии нет, причина названа', async () => {
    const t = setup([task(3, { repos: ['/w/elsewhere'] })]);
    const out = await startTask(t.deps, 'p1', refOf(task(3)));
    assert.equal(out.action, 'none');
    assert.equal(t.created.length, 0);
  });

  it('FR-1017: задача не из списков запуска, негодная ссылка, неизвестный проект и поставщик без create - отказ без сессии', async () => {
    const t = setup([task(3)]);
    await assert.rejects(() => startTask(t.deps, 'p1', refOf(task(9))), /не было в списках/);
    await assert.rejects(() => startTask(t.deps, 'p1', { ...refOf(task(3)), host: 'evil.com' }), /Некорректные аргументы/);
    await assert.rejects(() => startTask(t.deps, 'нет', refOf(task(3))), /Проект не найден/);
    await assert.rejects(() => startTask({ ...t.deps, sessions: () => undefined }, 'p1', refOf(task(3))), /сессии недоступны/);
    await assert.rejects(() => startTask({ ...t.deps, sessions: () => ({}) as unknown as Remote<SessionsV12> }, 'p1', refOf(task(3))), /сессии недоступны/);
    assert.equal(t.created.length, 0);
  });

  it('задача известна проекту, в котором её показали: в другом проекте с тем же remote она не найдена', async () => {
    const t = setup([task(3)]);
    t.deps.project = async (id) => ({ id, repos: [REPO_A] });
    await assert.rejects(() => startTask(t.deps, 'p2', refOf(task(3))), /не было в списках/);
  });
});

describe('FR-1012: начальный промпт сессии задачи', () => {
  it('S6: ссылка и команда статуса по трекеру; названия, автора и веток в промпте нет', async () => {
    const t = setup([task(3, { title: 'СЕКРЕТНОЕ-НАЗВАНИЕ' }), task(4, { kind: 'gitlab', host: 'git.corp', path: 'g/sub/p', title: 'x', key: taskKey({ kind: 'gitlab', host: 'git.corp', path: 'g/sub/p', number: 4 }), url: 'https://git.corp/g/sub/p/-/issues/4' })]);
    await startTask(t.deps, 'p1', refOf(task(3)));
    const prompt = t.created[0]?.request.prompt ?? '';
    assert.equal(prompt, 'Ознакомься с задачей https://github.com/acme/demo/issues/3. Когда приступишь к работе, смени её статус в трекере (gh issue edit), чтобы было видно, что задача в работе.');
    assert.ok(!prompt.includes('СЕКРЕТНОЕ'));
    await startTask(t.deps, 'p1', { kind: 'gitlab', host: 'git.corp', path: 'g/sub/p', number: 4 });
    assert.ok(t.created[1]?.request.prompt?.includes('https://git.corp/g/sub/p/-/issues/4') && t.created[1].request.prompt.includes('glab issue update'));
  });

  it('задача - прежний путь', async () => {
    const t = setup([task(5)]);
    await startTask(t.deps, 'p1', refOf(task(5)));
    assert.match(t.created[0]?.request.prompt ?? '', /issues\/5/);
  });

  it('шаблон берётся из встроенного текста, пока M-17 не даст свой', () => {
    assert.match(DEFAULT_PROMPTS['task.start'].text, /\{task_url\}/);
  });
});

describe('FR-1014, FR-1015: заголовок вкладки и привязка к сессии', () => {
  it('метка создаётся вместе с сессией: ключ с проектом, «#N название» одной строкой, статус, ссылка', async () => {
    const t = setup([task(7, { title: 'Починить\nвсё  сразу', workflow: ['workflow::review'] })]);
    await startTask(t.deps, 'p1', refOf(task(7)));
    assert.deepEqual(t.created[0]?.request.labels, {
      task: { key: bindingKey('p1', task(7).key), title: '#7 Починить всё сразу', status: 'открыта, workflow::review', url: 'https://github.com/acme/demo/issues/7' },
    });
    assert.deepEqual(await liveKeys(t.sessions, 'p1'), [task(7).key]);
    assert.deepEqual(await liveKeys(t.sessions, 'p2'), []);
  });

  it('FR-1013: у задачи с живой сессией «Начать» переключает на неё и второй сессии не создаёт; после выхода сессии - новая', async () => {
    const t = setup([task(3)]);
    await startTask(t.deps, 'p1', refOf(task(3)));
    assert.deepEqual(await startTask(t.deps, 'p1', refOf(task(3))), { action: 'switch', sessionId: 's1' });
    assert.deepEqual(t.revealed, ['s1']);
    assert.equal(t.created.length, 1);
    t.exited.add('s1');
    assert.deepEqual(await liveKeys(t.sessions, 'p1'), []);
    assert.deepEqual(await startTask(t.deps, 'p1', refOf(task(3))), { action: 'created', sessionId: 's2', repo: REPO_A });
  });

  it('двойной клик до ответа create: второй старт - busy, сессия одна; после ответа и после отказа ключ свободен', async () => {
    const t = setup([task(3)]);
    let release!: () => void;
    const original = t.sessions.create;
    (t.sessions as { create: unknown }).create = (request: SessionCreateRequest) => new Promise((resolve) => (release = () => resolve(original(request))));
    const first = startTask(t.deps, 'p1', refOf(task(3)));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(await startTask(t.deps, 'p1', refOf(task(3))), { action: 'busy' });
    release();
    assert.equal((await first).action, 'created');
    (t.sessions as { create: unknown }).create = async () => {
      throw new Error('нельзя');
    };
    t.exited.add('s1');
    await assert.rejects(() => startTask(t.deps, 'p1', refOf(task(3))), /нельзя/);
    (t.sessions as { create: unknown }).create = original;
    assert.equal((await startTask(t.deps, 'p1', refOf(task(3)))).action, 'created', 'после отказа ключ освобождён');
  });
});

describe('FR-1014: заголовок следует за задачей, закрытая задача не теряется', () => {
  it('applyStatuses: свежий статус из выборки заменяет метку живой сессии, ключ и ссылка прежние; чужой проект не трогается', async () => {
    const t = setup([task(3)]);
    await startTask(t.deps, 'p1', refOf(task(3)));
    await t.sessions.setLabels('s9', { task: bindingOf('p2', task(3)) }).catch(() => undefined);
    await applyStatuses(t.sessions, 'p1', { tasks: [task(3, { title: 'Новое название', state: 'closed' }) as never], tracked: [] });
    assert.deepEqual(t.labels.get('s1')?.task, { key: bindingKey('p1', task(3).key), title: '#3 Новое название', status: 'закрыта', url: task(3).url });
    await applyStatuses(t.sessions, 'p1', { tasks: [], tracked: [task(3, { title: 'Из tracked', state: 'closed' }) as never] });
    assert.equal(t.labels.get('s1')?.task?.title, '#3 Из tracked');
    await applyStatuses(t.sessions, 'p1', { tasks: [], tracked: [] });
    assert.equal(t.labels.get('s1')?.task?.title, '#3 Из tracked', 'задачи нет в ответе - метка прежняя');
  });

  it('trackedOf: ссылки на задачи сессий проекта берутся из адреса метки с прежним регистром пути; MR, чужой проект и негодный адрес пропускаются', async () => {
    const t = setup([task(3), task(4)]);
    const mixed: KnownTask = { ...task(5), path: 'Acme/Demo', url: 'https://github.com/Acme/Demo/issues/5' };
    await t.sessions.setLabels('a', { task: bindingOf('p1', mixed) });
    await t.sessions.setLabels('b', { task: bindingOf('p2', task(6)) });
    await t.sessions.setLabels('c', { task: { key: bindingKey('p1', 'x'), title: 'x', url: 'file:///etc/passwd' } });
    await t.sessions.setLabels('d', { mr: bindingOf('p1', task(7)) });
    assert.deepEqual(await trackedOf(t.sessions, 'p1'), [{ kind: 'github', host: 'github.com', path: 'Acme/Demo', number: 5 }]);
    assert.deepEqual((await boundTasks(t.sessions, 'p1')).map((b) => b.key), [mixed.key, 'x'], 'привязка с негодным адресом остаётся привязкой, но в tracked не попадает');
    assert.deepEqual(await trackedOf(undefined, 'p1'), []);
  });

  it('refFromUrl: адреса GitHub и GitLab (вложенные группы), чужие схемы и формы - null', () => {
    assert.deepEqual(refFromUrl('https://github.com/o/r/issues/5'), { kind: 'github', host: 'github.com', path: 'o/r', number: 5 });
    assert.deepEqual(refFromUrl('https://git.corp/g/sub/p/-/issues/7'), { kind: 'gitlab', host: 'git.corp', path: 'g/sub/p', number: 7 });
    for (const bad of [undefined, '', 'не адрес', 'http://github.com/o/r/issues/5', 'https://evil.com/o/r/issues/5', 'https://github.com/o/r/pull/5', 'https://github.com/o/r/issues/0', 'https://github.com/o/issues/5']) assert.equal(refFromUrl(bad), null, String(bad));
  });
});
