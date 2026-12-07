// Полоса кнопок под терминалом активной сессии: кнопки поставщиков отдаёт главная часть (`sessions.bar`), кнопки модели (suggested.ts) стоят в той же
// полосе после них и перед настройкой набора. Вид и классы - из command-bar.ts ai-cyborg.

import type { BarView } from '../bar.ts';
import type { OfferedAction } from '../agent-tools.ts';
import { el } from './dom.ts';
import { pressSuggested, suggestedButton, type ModelButtons, type Offer } from './suggested.ts';

export interface BarTarget {
  readonly body: HTMLElement;
  readonly sessionId: string;
  readonly exited: boolean;
  readonly model: ModelButtons;
  fit(): void;
  focus(): void;
}

export interface CommandBars {
  /** Активная вкладка, видимость или кнопки изменились. */
  refresh(): void;
  dispose(): void;
}

/** Меню у точки вида (диалог ядра); `undefined` - закрыто без выбора. */
export type BarMenu = (items: readonly { readonly id: string; readonly label: string }[], at: { readonly x: number; readonly y: number }) => Promise<string | undefined>;

/** Сколько держится отказ кнопки модели. */
export const SAID_MS = 8000;
const SAVE = 'save';
const EMPTY: BarView = { items: [], notices: [], saves: false };

interface Said {
  readonly text: string;
  readonly warn: boolean;
}

export function commandBars(run: (command: string, ...args: unknown[]) => Promise<unknown>, target: () => BarTarget | undefined, visible: () => boolean, menu?: BarMenu): CommandBars {
  let reported = '';
  let generation = 0;
  /** Нарисованная полоса вкладки и то, из чего она нарисована. */
  const drawn = new WeakMap<HTMLElement, { node: HTMLElement; key: string }>();
  /** Последний ответ главной части по сессии: кнопки модели меняются на экране сразу, не дожидаясь нового. */
  const views = new Map<string, BarView>();
  const said = new Map<string, Said>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Пока идёт отправка, второе нажатие ничего не добавляет: одна очередь у кнопок модели и поставщиков. */
  const busy = new Set<string>();

  const press = (source: string, at: BarTarget, itemId: string): Promise<unknown> => run('sessions.bar-press', source, at.sessionId, itemId);

  const paint = (): void => {
    const at = target();
    if (at) render(at, views.get(at.sessionId) ?? EMPTY);
  };

  function say(sessionId: string, text: string | null, warn = false): void {
    clearTimeout(timers.get(sessionId));
    timers.delete(sessionId);
    if (text === null) said.delete(sessionId);
    else said.set(sessionId, { text, warn });
    if (text !== null && warn) timers.set(sessionId, setTimeout(() => say(sessionId, null), SAID_MS));
    paint();
  }

  /** Меню по правой кнопке мыши; без пунктов клик не перехватывается. */
  function onMenu(button: HTMLElement, choices: readonly { readonly id: string; readonly label: string }[], chose: (id: string) => Promise<unknown>): void {
    if (!menu) return;
    button.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      void menu(choices, { x: event.clientX, y: event.clientY })
        .then((chosen) => (chosen === undefined ? undefined : chose(chosen)))
        .catch(() => undefined);
    });
  }

  function modelButton(at: BarTarget, action: OfferedAction, offer: Offer, view: BarView): HTMLElement {
    const node = suggestedButton(action, offer.ready, at.model.exited());
    node.addEventListener('click', () => {
      if (busy.has(at.sessionId)) return;
      busy.add(at.sessionId);
      void pressSuggested(action, {
        offer: () => at.model.offer(),
        exited: () => at.model.exited(),
        write: (data) => at.model.write(data),
        expand: (text) => run('sessions.bar-expand', at.sessionId, text) as Promise<{ text: string } | { reason: string }>,
        say: (text, warn) => say(at.sessionId, text, warn),
        focus: () => at.focus(),
      }).finally(() => busy.delete(at.sessionId));
    });
    if (view.saves) {
      onMenu(node, [{ id: SAVE, label: 'Сохранить как кнопку…' }], () =>
        run('sessions.bar-draft', { label: action.label, text: action.text, submit: action.submit === true, ...(action.description !== undefined && { description: action.description }) }).catch((error: unknown) =>
          say(at.sessionId, `${action.label}: ${error instanceof Error ? error.message : String(error)}`, true),
        ),
      );
    }
    return node;
  }

  function providerButton(at: BarTarget, item: BarView['items'][number]): HTMLElement {
    const classes = ['command-button', ...(item.submit ? [] : ['no-submit']), ...(item.fresh ? ['fresh'] : [])].join(' ');
    const button = el('button', { className: classes, textContent: item.label, title: item.fresh ? `Новая: записана сессией\n${item.title}` : item.title });
    button.type = 'button';
    button.disabled = at.exited && !item.always;
    button.addEventListener('click', () => {
      if (!item.always) {
        if (busy.has(at.sessionId)) return;
        busy.add(at.sessionId);
        say(at.sessionId, null);
      }
      void press(item.source, at, item.id)
        .then(() => {
          if (!item.always) at.focus();
        })
        .catch(() => undefined)
        .finally(() => {
          if (!item.always) busy.delete(at.sessionId);
        });
    });
    if (item.fresh) button.addEventListener('mouseenter', () => void run('sessions.bar-seen', item.source, item.id).catch(() => undefined));
    if (item.menu?.length) onMenu(button, item.menu, (chosen) => press(item.source, at, chosen));
    return button;
  }

  function render(at: BarTarget, view: BarView): void {
    const offer = at.model.offer();
    const mine = said.get(at.sessionId);
    const old = drawn.get(at.body);
    const key = JSON.stringify([at.sessionId, view, at.exited, offer, at.model.exited(), mine ?? null]);
    if (old?.key === key) return;
    if (view.items.length === 0 && view.notices.length === 0 && offer.actions.length === 0 && !mine) {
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
    // Кнопки модели - после заданных заранее (FR-12008) и перед служебными (`always`, настройка набора).
    const model = offer.actions.map((action) => modelButton(at, action, offer, view));
    let placed = false;
    for (const item of view.items) {
      if (item.always && !placed) {
        buttons.append(...model);
        placed = true;
      }
      if (item.separated) buttons.append(el('span', { className: 'command-separator' }));
      buttons.append(providerButton(at, item));
    }
    if (!placed) buttons.append(...model);
    // Своё сообщение полосы (ход и отказ кнопки модели) на время вытесняет сообщения поставщиков.
    const notices: BarView['notices'] = mine ? [] : view.notices;
    const warn = mine ? mine.warn : notices.some((n) => n.warn);
    const notice = el('div', { className: warn ? 'command-notice warn' : 'command-notice' });
    notice.setAttribute('role', 'status');
    notice.textContent = mine ? mine.text : notices.map((n) => n.text).join(' · ');
    notice.title = mine ? mine.text : notices.map((n) => n.title ?? '').filter(Boolean).join('\n');
    for (const from of notices) {
      for (const choice of from.actions ?? []) {
        const button = el('button', { className: 'command-notice-action', textContent: choice.label });
        button.type = 'button';
        button.addEventListener('click', () => void press(from.source, at, choice.id).catch(() => undefined));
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
      paint();
      void run('sessions.bar', at.sessionId)
        .then((view) => {
          // Опоздавший ответ не затирает более новый.
          if (mine !== generation) return;
          views.set(at.sessionId, view as BarView);
          render(at, view as BarView);
        })
        .catch(() => undefined);
    },
    dispose() {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
}
