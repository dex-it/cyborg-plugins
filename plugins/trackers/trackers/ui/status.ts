import type { Disposable, UiContext } from '@cyborg-harness/contracts';
import type { Indicator } from '../status-card.ts';
import type { CardState, ToStatusView } from '../status-activate.ts';
import { cy, el, messageOf } from './status-dom.ts';

// Вид `status` (панель инструментов основной области, вклад в полосу сессий): кнопка «Статус» с цветной точкой худшего состояния проекта и счётчиком записей, которые ждут человека
// (FR-11002, FR-11004; src/renderer/status.ts ai-cyborg, `paintButton`). Данные - от главной части: индикатор приходит сообщением `indicator`, нажатие просит окно карточки.
// У проекта без источников кнопки нет. Этот вид смонтирован всегда, поэтому он же сообщает главной части, на виду ли окно (таймер обновления, HA-1112).

export function mount(root: HTMLElement, ctx: UiContext): Disposable {
  const sheet = el('link', { rel: 'stylesheet', href: new URL('./status.css', import.meta.url).href });
  const dot = el('span', { className: 'status-dot' });
  dot.dataset.level = 'unknown';
  const count = el('span', { className: 'status-count', hidden: true });
  const button = cy('cy-button', { id: 'status-toggle', hidden: true });
  button.setAttribute('aria-haspopup', 'dialog');
  button.append(dot, count);
  root.append(sheet, button);

  let opening = false;
  const paint = (indicator: Indicator): void => {
    button.hidden = !indicator.visible;
    dot.dataset.level = indicator.level;
    count.hidden = indicator.count === 0;
    count.textContent = indicator.countText;
    button.title = indicator.title;
    button.setAttribute('aria-label', indicator.title);
  };
  const subscription = ctx.channel.onMessage((message) => {
    const m = message as ToStatusView | undefined;
    if (m?.type === 'indicator') paint(m.indicator);
  });
  // Сообщения, посланные до открытия вида, он не получает: состояние спрашивает командой.
  void ctx.commands
    .run('trackers.status.card')
    .then((state) => paint((state as CardState).indicator))
    .catch((error: unknown) => (button.title = `Статус: ${messageOf(error)}`));
  button.addEventListener('click', () => {
    if (opening) return;
    opening = true;
    void ctx.commands
      .run('trackers.status.open')
      .catch((error: unknown) => (button.title = `Статус: ${messageOf(error)}`))
      .finally(() => void (opening = false));
  });
  const reportWindow = (): void => void ctx.commands.run('trackers.status.window', document.hidden !== true).catch(() => undefined);
  document.addEventListener('visibilitychange', reportWindow);
  reportWindow();
  return {
    dispose() {
      subscription.dispose();
      document.removeEventListener('visibilitychange', reportWindow);
    },
  };
}
