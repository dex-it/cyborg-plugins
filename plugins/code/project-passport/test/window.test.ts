// Точка у проекта (`cyborg.project-badge`, рисует `projects`) и окно паспорта поверх настоящего ядра; DOM подменён минимумом (dom.ts).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Disposable, UiContext } from '@cyborg-harness/contracts';
import type { TestKernel } from '@cyborg-harness/testing';
import { FakeElement, until, withDocument } from './dom.ts';
import { DOC, fixture, HOME } from './kit.ts';

interface Badge {
  readonly provider: string;
  readonly text: string;
  readonly title: string;
  readonly tone: string;
}

const asRoot = (e: FakeElement) => e as unknown as HTMLElement;
const badges = async (kernel: TestKernel) => (await kernel.runOwn('projects', 'projects.badges', 'p')) as Badge[];

async function settled(kernel: TestKernel, text: string): Promise<Badge> {
  const end = Date.now() + 8000;
  for (;;) {
    const [badge] = await badges(kernel);
    if (badge?.text === text) return badge;
    if (Date.now() > end) assert.fail(`точка не стала «${text}»: ${JSON.stringify(badge)}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function context(kernel: TestKernel, plugin: string, view: string, extra: Partial<UiContext> = {}) {
  const messages: ((m: unknown) => void)[] = [];
  const disposable: Disposable = { dispose() {} };
  const ctx = {
    pluginId: plugin,
    view,
    commands: { run: (command: string, ...args: unknown[]) => kernel.runOwn(plugin, command, ...args) },
    channel: { post: async () => undefined, onMessage: (l: (m: unknown) => void) => (messages.push(l), disposable) },
    onVisibilityChange: () => disposable,
    modal: undefined,
    ...extra,
  } as unknown as UiContext;
  return { ctx, messages };
}

describe('точка паспорта', () => {
  it('projects рисует точку по вкладу паспорта: сначала «…», затем итог; перемена проекта проверяет заново', async () => {
    await using f = await fixture();
    const first = (await badges(f.kernel))[0];
    assert.deepEqual([first?.provider, first?.text, first?.title, first?.tone], ['project-passport', '…', 'Проверка паспорта…', 'busy']);
    const gaps = await settled(f.kernel, '12');
    assert.equal(gaps.title, 'Паспорт проекта: 12 пробелов');
    assert.equal(gaps.tone, 'warn');
    // Файлы изменились: без перемены проекта итог прежний (таймера нет), выбор проекта проверяет заново.
    for (const file of ['why.md', 'done.md']) f.put(f.dirs[0] as string, file, DOC);
    assert.equal((await badges(f.kernel))[0]?.text, '12');
    await f.kernel.run('projects.select', 'p');
    await settled(f.kernel, '10');
    assert.equal(f.porcelain(f.dirs[0] as string).includes('state.json'), false, 'точка ничего не пишет');
  });

  it('без плагина паспорта значков нет: список проектов прежний', async () => {
    await using f = await fixture({ without: true });
    assert.deepEqual(await badges(f.kernel), []);
    await withDocument(async () => {
      const { mount } = await import('../../projects/ui/projects.ts');
      const root = new FakeElement('div');
      const view = mount(asRoot(root), context(f.kernel, 'projects', 'projects').ctx);
      await until(() => (root.find('projects').items as unknown[] | undefined)?.length === 1, 'список получен');
      await until(() => root.find('badges').hidden, 'блок значков скрыт');
      assert.deepEqual(root.find('badges').children, []);
      view.dispose();
    });
  });

  it('точка в списке проектов нажимается и открывает окно паспорта', async () => {
    await using f = await fixture();
    await f.kernel.run('projects.select', 'p');
    await settled(f.kernel, '12');
    await withDocument(async () => {
      const { mount } = await import('../../projects/ui/projects.ts');
      const root = new FakeElement('div');
      const view = mount(asRoot(root), context(f.kernel, 'projects', 'projects').ctx);
      const dot = await until(() => root.findAll((e) => e.id === 'badge-project-passport')[0], 'точка нарисована');
      assert.equal(dot.textContent, '12');
      assert.equal(dot.getAttribute('aria-label'), 'Паспорт проекта: 12 пробелов');
      dot.fire('click');
      await until(() => f.kernel.modalFor('project-passport', 'passport'), 'окно паспорта открыто');
      assert.deepEqual(f.kernel.modalFor('project-passport', 'passport')?.data, { projectId: 'p', name: 'P' });
      view.dispose();
    });
  });
});

describe('окно паспорта', () => {
  const open = async (kernel: TestKernel, closed: unknown[] = []) => {
    const { mount } = await import('../ui/passport.ts');
    const root = new FakeElement('div');
    const modal = { data: { projectId: 'p', name: 'P' }, close: async (result: unknown) => void closed.push(result), resize: async () => undefined };
    const { ctx, messages } = context(kernel, 'project-passport', 'passport', { modal } as unknown as Partial<UiContext>);
    const view = mount(asRoot(root), ctx);
    return { root, view, messages };
  };
  const text = (root: FakeElement, id: string) => root.findAll((e) => e.id === id)[0]?.textContent;

  it('группы и строки, «Не нужно» и «Подтвердить черновик» меняют только состояние паспорта', async () => {
    await using f = await fixture();
    const repo = f.dirs[0] as string;
    f.put(repo, 'done.md', `${DOC} ≈`);
    const tracked = f.porcelain(repo);
    await withDocument(async () => {
      const closed: unknown[] = [];
      const { root, view } = await open(f.kernel, closed);
      await until(() => root.findAll((e) => e.id === `state:why:${repo}`)[0], 'строки нарисованы');
      assert.deepEqual(root.findAll((e) => e.tag === 'h3').map((e) => e.textContent), ['Продукт', 'Техника', 'Работа', 'Актуализация']);
      assert.equal(root.findAll((e) => e.id.startsWith('cap:')).length, 12);
      assert.deepEqual(root.findAll((e) => e.id === 'main'), [], 'у одного репозитория выбора главного нет');
      assert.equal(text(root, `state:why:${repo}`), 'файла нет');
      assert.equal(text(root, `state:done:${repo}`), '≈ не подтверждено');
      root.find(`approx:done:${repo}`).fire('click');
      await until(() => text(root, `state:done:${repo}`) === 'в порядке', 'черновик подтверждён');
      root.find(`not-needed:why:${repo}`).fire('click');
      await until(() => text(root, `state:why:${repo}`) === 'не нужно', 'способность снята');
      root.find(`needed:why:${repo}`).fire('click');
      await until(() => text(root, `state:why:${repo}`) === 'файла нет', 'способность возвращена');
      assert.deepEqual(
        f.porcelain(repo).split('\n').filter((line) => line !== '' && !tracked.includes(line)),
        ['?? .cyborg/passport/state.json'],
      );
      assert.equal(readFileSync(path.join(f.passportDir(repo), 'done.md'), 'utf8'), `${DOC} ≈`);
      root.find('close').fire('click');
      assert.deepEqual(closed, [null]);
      view.dispose();
      assert.deepEqual(root.children, []);
    });
  });

  it('несколько репозиториев: выбор главного, «Не нужно» только после отметки, текст агента идёт текстом', async () => {
    await using f = await fixture({ repos: 2 });
    const [a, b] = f.dirs as [string, string];
    f.put(a, 'architecture.md', DOC);
    f.put(a, 'state.json', JSON.stringify({ version: 1, probe: { at: 'x', outcomes: { why: { outcome: 'found', answer: '<img src=x onerror=1>', source: 'docs/a.md' } } } }));
    await withDocument(async () => {
      const { root, view } = await open(f.kernel);
      await until(() => root.findAll((e) => e.id === 'main')[0], 'выбор главного');
      const select = root.find('main');
      assert.equal(text(root, 'need-main'), 'Отметьте главный репозиторий');
      assert.deepEqual(root.findAll((e) => e.id.startsWith('not-needed:')), [], 'главный не отмечен: «Не нужно» писать некуда');
      select.value = a;
      select.fire('change');
      await until(() => root.findAll((e) => e.id === `confirm:why:${a}`)[0], 'ответ пробы ждёт подтверждения');
      assert.equal(root.find(`not-needed:architecture:${a}`).disabled, false);
      assert.ok(root.findAll((e) => e.textContent === 'Ответ агента: <img src=x onerror=1>').length === 1);
      assert.deepEqual(root.findAll((e) => e.id === `not-needed:architecture:${b}`), [], 'у технических строк неглавного репозитория кнопки нет');
      assert.equal(root.findAll((e) => e.tag === 'option' && e.textContent === 'repo1 · нет указателя на главный').length, 1);
      root.find(`confirm:why:${a}`).fire('click');
      await until(() => text(root, `state:why:${a}`) === 'в порядке', 'ответ подтверждён');
      view.dispose();
    });
  });

  it('кнопки агента: без sessions отключены с причиной, проверка файлов и подтверждения работают', async () => {
    await using f = await fixture();
    const repo = f.dirs[0] as string;
    await withDocument(async () => {
      const { root, view } = await open(f.kernel);
      const probe = await until(() => root.findAll((e) => e.id === 'probe')[0], 'кнопка пробы');
      assert.equal(probe.disabled, true);
      assert.equal(root.find(`fix:why:${repo}`).disabled, true);
      assert.equal(text(root, 'note'), 'Нет плагина sessions: проба и исправление недоступны');
      assert.equal(root.find(`not-needed:why:${repo}`).disabled, false);
      view.dispose();
    });
  });

  it('«Проверить агентом» и «Исправить» зовут главную часть и закрывают окно; отказ остаётся в окне', async () => {
    await using f = await fixture();
    const repo = f.dirs[0] as string;
    const calls: unknown[][] = [];
    const closed: unknown[] = [];
    await withDocument(async () => {
      const { mount } = await import('../ui/passport.ts');
      const root = new FakeElement('div');
      const base = (await f.kernel.run('project-passport.view', 'p')) as Record<string, unknown>;
      let fail = true;
      const ctx = {
        commands: {
          run: async (command: string, ...args: unknown[]) => {
            if (command === 'project-passport.view') return { ...base, agentUnavailable: null, fixSession: 's1' };
            calls.push([command, ...args]);
            if (fail) throw new Error('Проба идёт');
            return 's2';
          },
        },
        channel: { onMessage: () => ({ dispose() {} }) },
        modal: { data: { projectId: 'p' }, close: async (result: unknown) => void closed.push(result) },
      } as unknown as UiContext;
      const view = mount(asRoot(root), ctx);
      const probe = await until(() => root.findAll((e) => e.id === 'probe')[0], 'кнопка пробы');
      assert.equal(probe.disabled, false);
      probe.fire('click');
      await until(() => text(root, 'error') === 'Проба идёт', 'отказ показан');
      assert.deepEqual(closed, []);
      fail = false;
      const fix = root.find(`fix:why:${repo}`);
      assert.equal((fix as unknown as { title: string }).title, 'Перейти к сессии настройки паспорта');
      fix.fire('click');
      await until(() => closed.length === 1, 'окно закрыто');
      assert.deepEqual(calls, [['project-passport.probe', 'p'], ['project-passport.fix', 'p', 'why', repo]]);
      view.dispose();
    });
  });

  it('вид объявлен модальным, стили рядом с модулем', () => {
    const manifest = JSON.parse(readFileSync(path.join(HOME, 'manifest.json'), 'utf8')) as { ui: { views: { passport: { area: string } } }; permissions: Record<string, string[]> };
    assert.equal(manifest.ui.views.passport.area, 'modal');
    assert.deepEqual(manifest.permissions, { 'fs.read': ['workspace', 'workspace.worktrees'], 'fs.write': ['workspace'] });
    assert.ok(readFileSync(path.join(HOME, 'ui', 'passport.css'), 'utf8').includes('.passport-row'));
  });
});
