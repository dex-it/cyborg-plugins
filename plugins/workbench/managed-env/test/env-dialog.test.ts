// Порт test/env-dialog.test.ts ai-cyborg: вид монтируется как во фрейме окна, главную часть заменяют команды-заглушки.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { UiContext } from '@cyborg-harness/contracts';
import type { EnvVarView, EnvView } from '../env-vars.ts';
import { mount } from '../ui/env.ts';
import { FakeElement, until, withDocument } from './dom.ts';

const expr = (id: string, command: string) => ({ id, kind: 'expr' as const, command });
const variable = (over: Partial<EnvVarView>): EnvVarView => ({
  name: 'TOKEN',
  candidates: [expr('aaaaaaaa', 'pass show a'), expr('bbbbbbbb', 'pass show b')],
  choice: { kind: 'selected', candidate: 'aaaaaaaa' },
  status: { kind: 'evaluating' } as EnvVarView['status'],
  unapplied: false,
  notes: [],
  ...over,
});

const DIRENV = 'eval-direnv';

interface Prelaunch {
  view: { project?: { id: string; name: string }; command?: string; direnv?: string; problem?: string };
  /** Отказ сохранения. */
  refuse: string;
}

interface Window {
  selected: [string, string][];
  calls: [string, ...unknown[]][];
  root: FakeElement;
  body(): FakeElement[];
  radios(): FakeElement[];
  again(): FakeElement[];
  reveal(): FakeElement[];
  /** Сообщение главной части: «состояние изменилось». */
  changed(next: EnvVarView): void;
  closed(): number;
}

async function open(v: EnvVarView, check: (w: Window) => Promise<void> | void, failureOutput: string | null = null, prelaunch: Partial<Prelaunch> = {}): Promise<void> {
  await withDocument(async () => {
    let view: EnvView = { vars: [v], problems: [], starting: true };
    const selected: [string, string][] = [];
    const calls: [string, ...unknown[]][] = [];
    let notify: (message: unknown) => void = () => undefined;
    let closed = 0;
    const answers: Record<string, (...args: unknown[]) => unknown> = {
      view: () => view,
      save: () => view,
      select: (name, id) => (selected.push([name as string, id as string]), { ok: true }),
      reveal: () => 'значение-из-памяти',
      'failure-output': () => failureOutput,
      names: () => ['HOME', 'TOKEN', 'ZZ_KEY'],
      'prelaunch-view': () => ({ project: null, command: '', direnv: DIRENV, ...prelaunch.view }),
      'prelaunch-save': () => {
        if (prelaunch.refuse) throw new Error(prelaunch.refuse);
      },
      'prelaunch-draft': () => undefined,
    };
    const ctx = {
      commands: {
        run: async (name: string, ...args: unknown[]) => {
          calls.push([name, ...args]);
          return answers[name.replace('managed-env.', '')]?.(...args);
        },
      },
      channel: { onMessage: (listener: (message: unknown) => void) => ((notify = listener), { dispose() {} }) },
      modal: { close: async () => void closed++ },
    } as unknown as UiContext;
    const root = new FakeElement('div');
    const mounted = mount(root as unknown as HTMLElement, ctx);
    const body = () => root.find('env-body').findAll(() => true);
    await until(() => body().length > 1, 'окно отрисовано');
    const labelled = (label: string) => body().filter((n) => n.getAttribute('aria-label') === label);
    await check({
      selected,
      calls,
      root,
      body,
      radios: () => body().filter((n) => n.type === 'radio'),
      again: () => labelled('Вычислить заново'),
      reveal: () => labelled('Показать значение'),
      changed: (next) => {
        view = { vars: [next], problems: [], starting: false };
        notify({ type: 'changed' });
      },
      closed: () => closed,
    });
    mounted.dispose();
  });
}

describe('окно «Окружение»: выбор кандидата во время вычисления', () => {
  for (const [title, v] of [
    ['стартовое вычисление выбранного выражения', variable({})],
    ['вычисление, начатое выбором человека (кандидат ещё не выбран)', variable({ choice: { kind: 'untouched' } })],
  ] as const) {
    it(`${title}: отметки кандидатов доступны, выбор другого уходит в главную часть`, () =>
      open(v, ({ radios, selected }) => {
        assert.equal(radios().length, 2);
        assert.ok(radios().every((r) => !r.disabled));
        radios()[1]?.fire('change');
        assert.deepEqual(selected, [['TOKEN', 'bbbbbbbb']]);
      }));
  }

  it('вычисление, начатое выбором кандидата B: отмечен B, ↻ стоит у B и вычисляет его, а не прежний выбор', () =>
    open(variable({ status: { kind: 'evaluating', candidate: 'bbbbbbbb' } }), ({ radios, again, selected }) => {
      assert.deepEqual(radios().map((r) => r.checked), [false, true]);
      assert.equal(again().length, 1);
      again()[0]?.fire('click');
      assert.deepEqual(selected, [['TOKEN', 'bbbbbbbb']], 'нажатие повторяет вычисление показанного B, не подменяет его прежним A');
    }));

  it('вычисление выбором при непроставленном выборе: отмечен вычисляемый, не первый', () =>
    open(variable({ choice: { kind: 'untouched' }, status: { kind: 'evaluating', candidate: 'bbbbbbbb' } }), ({ radios }) => {
      assert.deepEqual(radios().map((r) => r.checked), [false, true]);
    }));
});

describe('окно «Окружение»: показ значения', () => {
  it('у выбранного вычисленного выражения - ↻ и показ значения; у выбранного литерала их нет', async () => {
    await open(variable({ status: { kind: 'idle' } }), ({ again, reveal }) => {
      assert.equal(again().length, 1);
      assert.equal(reveal().length, 1);
    });
    await open(variable({ candidates: [{ id: 'cccccccc', kind: 'literal', value: 'v' }], choice: { kind: 'selected', candidate: 'cccccccc' }, status: { kind: 'idle' } }), ({ again, reveal }) => {
      assert.equal(again().length, 0);
      assert.equal(reveal().length, 0, 'литерал и так виден в поле');
    });
  });

  it('пока выражение вычисляется или значения нет, показа нет', async () => {
    await open(variable({}), ({ reveal }) => assert.equal(reveal().length, 0));
    await open(variable({ status: { kind: 'idle' }, unapplied: true }), ({ reveal }) => assert.equal(reveal().length, 0));
  });

  it('значение видно только после кнопки и пропадает, когда состояние переменной сменилось', () =>
    open(variable({ status: { kind: 'idle' } }), async ({ body, reveal, changed }) => {
      const shown = () => body().filter((n) => n.className === 'env-value').map((n) => n.textContent);
      assert.deepEqual(shown(), []);
      reveal()[0]?.fire('click');
      await until(() => shown().length === 1, 'значение показано');
      assert.deepEqual(shown(), ['значение-из-памяти']);
      changed(variable({ choice: { kind: 'unset' }, status: { kind: 'idle' } }));
      await until(() => shown().length === 0, 'значение убрано');
    }));
});

describe('окно «Окружение»: вывод ошибки и подсказка к команде', () => {
  it('вывод ошибки вычисления не показан, пока не нажата «Показать вывод команды»', () =>
    open(
      variable({ choice: { kind: 'untouched' }, status: { kind: 'failed', reason: 'команда завершилась с ошибкой', output: true } }),
      async ({ body }) => {
        assert.ok(!body().some((n) => n.textContent.includes('sk-secret')));
        const show = body().filter((n) => n.textContent === 'Показать вывод команды');
        assert.equal(show.length, 1);
        show[0]?.fire('click');
        await until(() => body().some((n) => n.className === 'env-stderr'), 'вывод показан');
        assert.deepEqual(body().filter((n) => n.className === 'env-stderr').map((n) => n.textContent), ['/bin/sh: 1: sk-secret: not found']);
      },
      '/bin/sh: 1: sk-secret: not found',
    ));

  it('у неудачи без вывода кнопки нет', () =>
    open(variable({ status: { kind: 'failed', reason: 'отменено', output: false } }), ({ body }) => {
      assert.equal(body().filter((n) => n.textContent === 'Показать вывод команды').length, 0);
    }));

  it('команда, обёрнутая в "$(…)", получает подсказку под строкой; обычная - нет', () =>
    open(variable({ candidates: [expr('aaaaaaaa', '"$(pass show a)"'), expr('bbbbbbbb', 'pass show b')], status: { kind: 'idle' } }), ({ body }) => {
      const hints = body().filter((n) => n.className === 'hint env-command-hint');
      assert.equal(hints.length, 1);
      assert.match(hints[0]?.textContent ?? '', /уберите обёртку/);
    }));
});

describe('окно «Окружение»: подсказка имени и кнопки', () => {
  it('поле нового имени подсказывает унаследованные имена, кроме заведённых; клик подставляет имя', () =>
    open(variable({}), ({ root }) => {
      const input = root.find('env-new-name');
      const list = root.find('env-names');
      input.fire('focus');
      assert.equal(list.hidden, true, 'список открылся без ввода');
      input.value = '';
      input.fire('input');
      assert.deepEqual(list.children.map((o) => o.textContent), ['HOME', 'ZZ_KEY']);
      assert.equal(list.hidden, false);
      input.value = 'key';
      input.fire('input');
      assert.deepEqual(list.children.map((o) => o.textContent), ['ZZ_KEY']);
      list.children[0]?.fire('click');
      assert.equal(input.value, 'ZZ_KEY');
      assert.equal(list.hidden, true);
    }));

  it('«Добавить» и «Снять» шлют имя из поля, «Закрыть» закрывает окно', () =>
    open(variable({}), async ({ root, calls, closed }) => {
      const input = root.find('env-new-name');
      input.value = ' NEW_VAR ';
      root.find('env-add').fire('click');
      await until(() => calls.some(([name]) => name === 'managed-env.save'), 'сохранение');
      const defs = calls.find(([name]) => name === 'managed-env.save')?.[1] as { name: string }[];
      assert.deepEqual(defs.map((d) => d.name), ['TOKEN', 'NEW_VAR']);
      await until(() => input.value === '', 'поле очищено');
      input.value = 'HOME';
      root.find('env-unset-new').fire('click');
      await until(() => calls.some(([name, arg]) => name === 'managed-env.unset' && arg === 'HOME'), 'снятие');
      root.find('env-close').fire('click');
      assert.equal(closed(), 1);
    }));
});

const PROJECT = { id: 'p1', name: 'Шлюз' };
const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
const prelaunchCalls = (w: Window): unknown[] => w.calls.filter(([name]) => name === 'managed-env.prelaunch-save' || name === 'managed-env.prelaunch-draft');

describe('окно «Окружение»: команда перед запуском Claude', () => {
  it('без выбранного проекта блока нет', async () => {
    await open(variable({}), (w) => assert.equal(w.root.find('env-prelaunch').hidden, true));
  });

  it('блок называет проект, direnv предлагается только пустому полю и подставляется с сохранением', async () => {
    await open(variable({}), async (w) => {
      await until(() => !w.root.find('env-prelaunch').hidden, 'блок показан');
      assert.equal(w.root.find('env-prelaunch-title').textContent, 'Команда перед запуском Claude · Шлюз');
      const direnv = w.root.find('env-prelaunch-direnv');
      assert.equal(direnv.hidden, false);
      direnv.fire('click');
      assert.equal(w.root.find('env-prelaunch-command').value, DIRENV);
      assert.equal(direnv.hidden, true);
      assert.deepEqual(prelaunchCalls(w), [['managed-env.prelaunch-save', 'p1', DIRENV]]);
    }, null, { view: { project: PROJECT } });
  });

  it('набор уходит черновиком, изменение сохраняется один раз; возврат к сохранённому снимает черновик', async () => {
    await open(variable({}), async (w) => {
      await until(() => !w.root.find('env-prelaunch').hidden, 'блок показан');
      const field = w.root.find('env-prelaunch-command');
      assert.equal(field.value, 'nvm use');
      assert.equal(w.root.find('env-prelaunch-direnv').hidden, true);
      field.value = 'nvm use 22';
      field.fire('input');
      field.value = 'nvm use';
      field.fire('input');
      field.fire('change');
      field.value = '';
      field.fire('input');
      assert.equal(w.root.find('env-prelaunch-direnv').hidden, false);
      field.fire('change');
      field.fire('change');
      await tick();
      assert.deepEqual(prelaunchCalls(w), [
        ['managed-env.prelaunch-draft', 'p1', 'nvm use 22'],
        ['managed-env.prelaunch-draft', 'p1'],
        ['managed-env.prelaunch-draft', 'p1', ''],
        ['managed-env.prelaunch-save', 'p1', ''],
      ]);
    }, null, { view: { project: PROJECT, command: 'nvm use' } });
  });

  it('отказ сохранения и ошибка чтения видны в окне, поле остаётся рабочим', async () => {
    await open(variable({}), async (w) => {
      await until(() => !w.root.find('env-prelaunch').hidden, 'блок показан');
      assert.equal(w.root.find('env-error').textContent, 'Файл повреждён');
      const field = w.root.find('env-prelaunch-command');
      field.value = 'x';
      field.fire('change');
      await until(() => w.root.find('env-error').textContent === 'Команда длиннее 64 КиБ', 'отказ показан');
      field.fire('change');
      await tick();
      assert.equal(prelaunchCalls(w).length, 2, 'несохранённое сохраняется снова');
    }, null, { view: { project: PROJECT, problem: 'Файл повреждён' }, refuse: 'Команда длиннее 64 КиБ' });
  });
});

describe('окно «Окружение»: Escape (FR-21014)', () => {
  const literal = { candidates: [{ id: 'cccccccc', kind: 'literal' as const, value: 'v' }], choice: { kind: 'selected' as const, candidate: 'cccccccc' }, status: { kind: 'idle' } as EnvVarView['status'] };

  it('закрывает окно; набранное в поле сначала сохраняется', () =>
    open(variable(literal), async ({ body, calls, closed }) => {
      const input = body().find((n) => n.getAttribute('aria-label') === 'Значение TOKEN')!;
      input.focus();
      // Браузер шлёт `change` при уходе фокуса из изменённого поля.
      input.addEventListener('blur', () => void input.fire('change'));
      input.value = 'новое';
      input.fire('keydown', { key: 'Escape' });
      assert.equal(closed(), 1);
      const saved = calls.find(([name]) => name === 'managed-env.save');
      assert.equal((saved?.[1] as { candidates: { value: string }[] }[])[0]?.candidates[0]?.value, 'новое');
    }));

  it('список имён и строка «+ значение» забирают свой Escape: окно остаётся', () =>
    open(variable(literal), ({ root, body, closed }) => {
      const name = root.find('env-new-name');
      name.value = 'ZZ';
      name.fire('input');
      assert.equal(root.find('env-names').hidden, false);
      name.fire('keydown', { key: 'Escape' });
      assert.equal(root.find('env-names').hidden, true);
      body().find((n) => n.textContent === '+ значение')!.fire('click');
      body().find((n) => n.getAttribute('aria-label') === 'Новое значение TOKEN')!.fire('keydown', { key: 'Escape' });
      assert.equal(closed(), 0);
      name.fire('keydown', { key: 'Escape' });
      assert.equal(closed(), 1);
    }));

  it('другие клавиши, ввод IME и закрытое окно вида не закрывают', () => {
    let after: (() => void) | undefined;
    return open(variable(literal), ({ root, closed }) => {
      root.fire('keydown', { key: 'Enter' });
      root.fire('keydown', { key: 'Escape', isComposing: true });
      assert.equal(closed(), 0);
      after = () => {
        root.fire('keydown', { key: 'Escape' });
        assert.equal(closed(), 0);
      };
    }).then(() => after?.());
  });
});
