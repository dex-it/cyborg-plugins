// Область «Замок окна»: задать, сменить и снять PIN, закрыть окно сейчас.

import type { Disposable, UiContext, UiModule } from '@cyborg-harness/contracts';
import type { Outcome, Status } from '../index.ts';
import { button, describe, failure, pinInput, stylesheet } from './form.ts';

export function mount(root: HTMLElement, ctx: UiContext): Disposable {
  const form = document.createElement('form');
  const current = pinInput('current', 'Текущий PIN');
  const next = pinInput('next', 'Новый PIN');
  const repeat = pinInput('repeat', 'Новый PIN ещё раз');
  const save = button('save', 'Задать PIN');
  const remove = button('clear', 'Снять PIN');
  const key = ctx.keys.of('pin-lock.lock');
  const lock = button('lock', key === undefined ? 'Закрыть окно' : `Закрыть окно (${key})`);
  const status = Object.assign(document.createElement('output'), { id: 'status' });
  form.append(current, next, repeat, save, remove, lock, status);
  root.append(stylesheet(), form);
  form.addEventListener('submit', (event) => event.preventDefault());

  const refresh = (): Promise<void> =>
    ctx.commands.run('pin-lock.status').then((value) => {
      const { pinSet } = value as Status;
      current.hidden = !pinSet;
      remove.hidden = !pinSet;
      lock.hidden = !pinSet;
      save.textContent = pinSet ? 'Сменить PIN' : 'Задать PIN';
    });
  const run = (done: string, command: string, ...args: unknown[]): void => {
    status.textContent = 'Проверяю';
    void ctx.commands
      .run(command, ...args)
      .then((outcome) => {
        status.textContent = describe(outcome as Outcome, done);
        for (const input of [current, next, repeat]) input.value = '';
        return refresh();
      })
      .catch((error: unknown) => (status.textContent = failure(error)));
  };
  save.addEventListener('click', () => {
    if (next.value !== repeat.value) status.textContent = 'Новые PIN не совпадают.';
    else run('PIN сохранён.', 'pin-lock.set-pin', next.value, current.value);
  });
  remove.addEventListener('click', () => run('PIN снят.', 'pin-lock.clear-pin', current.value));
  lock.addEventListener('click', () => run('', 'pin-lock.lock'));
  void refresh().catch((error: unknown) => (status.textContent = failure(error)));
  // PIN могли задать из другого окна: при каждом показе состояние читается заново.
  const shown = ctx.onVisibilityChange((visible) => void (visible && refresh().catch(() => undefined)));
  return {
    dispose: () => {
      shown.dispose();
      root.replaceChildren();
    },
  };
}

mount satisfies UiModule<HTMLElement>['mount'];
