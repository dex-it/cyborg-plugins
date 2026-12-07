// Полоса кнопок под терминалом активной сессии: вид только рисует то, что отдала главная часть (`sessions.bar`). Вид и классы - из command-bar.ts ai-cyborg.

import type { BarView } from '../bar.ts';
import { el } from './dom.ts';

export interface BarTarget {
  readonly body: HTMLElement;
  readonly sessionId: string;
  readonly exited: boolean;
  fit(): void;
  focus(): void;
}

export interface CommandBars {
  /** Активная вкладка, видимость или кнопки изменились. */
  refresh(): void;
}

export function commandBars(run: (command: string, ...args: unknown[]) => Promise<unknown>, target: () => BarTarget | undefined, visible: () => boolean): CommandBars {
  let reported = '';
  let generation = 0;
  /** Нарисованная полоса вкладки и то, из чего она нарисована. */
  const drawn = new WeakMap<HTMLElement, { node: HTMLElement; key: string }>();

  function render(at: BarTarget, view: BarView): void {
    const old = drawn.get(at.body);
    const key = JSON.stringify([view, at.exited]);
    if (old?.key === key) return;
    if (view.items.length === 0 && view.notices.length === 0) {
      if (!old) return;
      old.node.remove();
      drawn.delete(at.body);
      at.fit();
      return;
    }
    const root = el('div', { className: 'command-bar' });
    root.setAttribute('role', 'toolbar');
    root.setAttribute('aria-label', 'Команды сессии');
    const buttons = el('div', { className: 'command-buttons' });
    for (const item of view.items) {
      if (item.separated) buttons.append(el('span', { className: 'command-separator' }));
      const button = el('button', { className: item.submit ? 'command-button' : 'command-button no-submit', textContent: item.label, title: item.title });
      button.type = 'button';
      button.disabled = at.exited && !item.always;
      button.addEventListener('click', () => {
        void run('sessions.bar-press', item.source, at.sessionId, item.id)
          .then(() => {
            if (!item.always) at.focus();
          })
          .catch(() => undefined);
      });
      buttons.append(button);
    }
    const notice = el('div', { className: view.notices.some((n) => n.warn) ? 'command-notice warn' : 'command-notice' });
    notice.setAttribute('role', 'status');
    notice.textContent = view.notices.map((n) => n.text).join(' · ');
    notice.title = view.notices.map((n) => n.title ?? '').filter(Boolean).join('\n');
    root.append(buttons, notice);
    old?.node.remove();
    at.body.append(root);
    drawn.set(at.body, { node: root, key });
    at.fit();
  }

  return {
    refresh() {
      const at = target();
      const shown = at && visible() ? at.sessionId : '';
      if (shown !== reported) {
        reported = shown;
        void run('sessions.bar-shown', shown).catch(() => undefined);
      }
      if (!at) return;
      const mine = ++generation;
      void run('sessions.bar', at.sessionId)
        .then((view) => {
          if (mine === generation) render(at, view as BarView);
        })
        .catch(() => undefined);
    },
  };
}
