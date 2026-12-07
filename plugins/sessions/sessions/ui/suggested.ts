import { el } from './dom.ts';
import type { OfferedAction } from '../agent-tools.ts';

// Кнопка, предложенная моделью, на общей полосе под терминалом (command-bar.ts; FR-12008, вид и отправка из src/renderer/command-bar.ts ai-cyborg). Что
// показать и когда снять, решает главная часть (delegation.ts); здесь - вид и нажатие. Реплика видна на кнопке второй строкой: так требует контракт
// `cyborg.agent-tool` (подпись задаёт модель, человек должен видеть, что уйдёт). Подписи строятся только через textContent.

/** Пауза между текстом и Enter (FR-12002): пакет «текст и Enter» TUI вправе принять за вставку, где Enter - перевод строки. */
export const SUBMIT_DELAY_MS = 150;
const PLACEHOLDER = /\{(?:branch|pr|task)\}/g;

export interface Offer {
  readonly actions: readonly OfferedAction[];
  /** Агент ждёт новой реплики: кнопка с `submit` нажимает Enter. */
  readonly ready: boolean;
}

export const NO_OFFER: Offer = { actions: [], ready: false };

/** Кнопки модели одной вкладки; всё читается в момент вызова, а не при отрисовке. */
export interface ModelButtons {
  offer(): Offer;
  /** Сессия вышла или её терминал не открыт: кнопки недоступны. */
  exited(): boolean;
  /** Ввод в сессию тем же путём, что клавиатура. */
  write(data: string): Promise<void>;
}

export interface SuggestedPress extends ModelButtons {
  /** Подстановки (FR-12003) раскрывает набор кнопок-команд. */
  expand(text: string): Promise<{ readonly text: string } | { readonly reason: string }>;
  /** Сообщение у полосы; `null` - убрать. `warn` - отказ: гаснет сам. */
  say(text: string | null, warn?: boolean): void;
  focus(): void;
}

export async function pressSuggested(action: OfferedAction, at: SuggestedPress): Promise<void> {
  const refuse = (reason: string): void => at.say(`${action.label}: ${reason}`, true);
  if (at.exited()) return refuse('сессия завершена, команда не отправлена');
  try {
    at.say(null);
    let text = action.text;
    const needs = [...new Set(text.match(PLACEHOLDER))];
    if (needs.length > 0) {
      at.say(`${action.label}: ищу ${needs.join(', ')}…`);
      const out = await at.expand(text);
      if ('reason' in out) return refuse(out.reason);
      if (at.exited()) return refuse('сессия завершилась, команда не отправлена');
      // Пока искали значения, человек мог начать новый запрос или агент спросить разрешение: текст ушёл бы в чужое поле ввода.
      if (!at.offer().actions.some((now) => now.label === action.label && now.text === action.text)) return refuse('предложение уже снято, текст не отправлен');
      text = out.text;
      // Значение в начале реплики: проверка предложения видела подстановку, а не его.
      if (text.startsWith('!')) return refuse('после подстановки реплика начинается с «!», текст не отправлен');
    }
    const submit = action.submit === true && !text.startsWith('/') && at.offer().ready;
    await at.write(text);
    if (submit) {
      await new Promise((resolve) => setTimeout(resolve, SUBMIT_DELAY_MS));
      if (at.exited()) return refuse('сессия завершилась, Enter не отправлен');
      // За паузу агент мог спросить разрешение: Enter ответил бы за человека.
      if (!at.offer().ready) return refuse('агент больше не ждёт реплики, Enter не отправлен');
      await at.write('\r');
    }
    at.say(null);
    at.focus();
  } catch (error) {
    refuse(error instanceof Error ? error.message : String(error));
  }
}

export function suggestedButton(action: OfferedAction, ready: boolean, exited: boolean): HTMLButtonElement {
  const sends = action.submit === true && ready;
  const node = el('button', { type: 'button', className: `command-button suggested${sends ? '' : ' no-submit'}` });
  node.disabled = exited;
  node.title = ['Предложено моделью', action.description ?? '', action.text, sends ? '(нажатие отправит текст с Enter)' : '(текст вставляется без Enter)'].filter(Boolean).join('\n');
  node.append(el('span', { className: 'label', textContent: `✦ ${action.label}` }), el('span', { className: 'reply', textContent: action.text }));
  return node;
}
