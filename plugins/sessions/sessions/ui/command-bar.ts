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

/** Меню у точки вида (диалог ядра); `undefined` - закрыто без выбора. */
export type BarMenu = (items: readonly { readonly id: string; readonly label: string }[], at: { readonly x: number; readonly y: number }) => Promise<string | undefined>;

export function commandBars(run: (command: string, ...args: unknown[]) => Promise<unknown>, target: () => BarTarget | undefined, visible: () => boolean, menu?: BarMenu): CommandBars {
  let reported = '';
  let generation = 0;
  /** Нарисованная полоса вкладки и то, из чего она нарисована. */
  const drawn = new WeakMap<HTMLElement, { node: HTMLElement; key: string }>();

  const press = (source: string, at: BarTarget, itemId: string): Promise<unknown> => run('sessions.bar-press', source, at.sessionId, itemId);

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
      const classes = ['command-button', ...(item.submit ? [] : ['no-submit']), ...(item.fresh ? ['fresh'] : [])].join(' ');
      const button = el('button', { className: classes, textContent: item.label, title: item.fresh ? `Новая: записана сессией\n${item.title}` : item.title });
      button.type = 'button';
      button.disabled = at.exited && !item.always;
      button.addEventListener('click', () => {
        void press(item.source, at, item.id)
          .then(() => {
            if (!item.always) at.focus();
          })
          .catch(() => undefined);
      });
      if (item.fresh) button.addEventListener('mouseenter', () => void run('sessions.bar-seen', item.source, item.id).catch(() => undefined));
      const choices = item.menu;
      if (choices?.length && menu) {
        button.addEventListener('contextmenu', (event) => {
          event.preventDefault();
          void menu(choices, { x: event.clientX, y: event.clientY })
            .then((chosen) => (chosen === undefined ? undefined : press(item.source, at, chosen)))
            .catch(() => undefined);
        });
      }
      buttons.append(button);
    }
    const notice = el('div', { className: view.notices.some((n) => n.warn) ? 'command-notice warn' : 'command-notice' });
    notice.setAttribute('role', 'status');
    notice.textContent = view.notices.map((n) => n.text).join(' · ');
    notice.title = view.notices.map((n) => n.title ?? '').filter(Boolean).join('\n');
    for (const said of view.notices) {
      for (const choice of said.actions ?? []) {
        const button = el('button', { className: 'command-notice-action', textContent: choice.label });
        button.type = 'button';
        button.addEventListener('click', () => void press(said.source, at, choice.id).catch(() => undefined));
        notice.append(button);
      }
    }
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
