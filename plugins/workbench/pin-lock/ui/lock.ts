// Экран замка: единственное, что видно и доступно, пока окно закрыто.

import type { Disposable, UiContext, UiModule } from '@cyborg-harness/contracts';
import type { Outcome } from '../index.ts';
import { button, describe, failure, pinInput, stylesheet } from './form.ts';

export function mount(root: HTMLElement, ctx: UiContext): Disposable {
  const form = document.createElement('form');
  form.className = 'overlay';
  const pin = pinInput('pin', 'PIN');
  const unlock = button('unlock', 'Открыть');
  const status = Object.assign(document.createElement('output'), { id: 'status', textContent: 'Окно закрыто' });
  form.append(pin, unlock, status);
  root.append(stylesheet(), form);
  pin.focus();
  const submit = (): void => {
    const value = pin.value;
    if (value === '') return;
    pin.value = '';
    status.textContent = 'Проверяю';
    void ctx.commands.run('pin-lock.unlock', value).then(
      (outcome) => (status.textContent = describe(outcome as Outcome, 'Открыто')),
      (error: unknown) => (status.textContent = failure(error)),
    );
  };
  unlock.addEventListener('click', submit);
  pin.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    submit();
  });
  form.addEventListener('submit', (event) => event.preventDefault());
  return { dispose: () => root.replaceChildren() };
}

mount satisfies UiModule<HTMLElement>['mount'];
