import { el } from './dom.ts';
import type { OfferedAction } from '../agent-tools.ts';

// Полоса кнопок, предложенных моделью, под терминалом вкладки (FR-12008, вид и отправка из src/renderer/command-bar.ts ai-cyborg). Что показать и когда
// снять, решает главная часть (delegation.ts); здесь - вид и нажатие. Реплика видна на кнопке второй строкой: так требует контракт `cyborg.agent-tool`
// (подпись задаёт модель, человек должен видеть, что уйдёт). Подписи строятся только через textContent.

/** Пауза между текстом и Enter (FR-12002): пакет «текст и Enter» TUI вправе принять за вставку, где Enter - перевод строки. */
export const SUBMIT_DELAY_MS = 150;
const SAID_MS = 6000;
const PLACEHOLDER = /\{(branch|pr|task)\}/;

export interface Offer {
  readonly actions: readonly OfferedAction[];
  /** Агент ждёт новой реплики: кнопка с `submit` нажимает Enter. */
  readonly ready: boolean;
}

export const NO_OFFER: Offer = { actions: [], ready: false };

export interface SuggestedDeps {
  /** Сессия вышла или её терминал не открыт: кнопки недоступны. */
  exited(): boolean;
  /** Ввод в сессию тем же путём, что клавиатура. */
  write(data: string): Promise<void>;
  focus(): void;
  /** Полоса появилась или исчезла: терминалу пора пересчитать размер. */
  layout(): void;
}

export interface SuggestedBar {
  readonly element: HTMLElement;
  show(offer: Offer): void;
  dispose(): void;
}

export function createSuggestedBar(deps: SuggestedDeps): SuggestedBar {
  const element = el('div', { className: 'command-bar suggested-bar' });
  element.hidden = true;
  const buttons = el('div', { className: 'command-buttons' });
  const notice = el('div', { className: 'command-notice' });
  notice.setAttribute('role', 'status');
  element.append(buttons, notice);
  let offer = NO_OFFER;
  let rendered = '';
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const say = (text: string): void => {
    clearTimeout(timer);
    notice.textContent = text;
    if (text) timer = setTimeout(() => (notice.textContent = ''), SAID_MS);
  };

  async function run(action: OfferedAction): Promise<void> {
    if (running) return;
    if (deps.exited()) return say(`${action.label}: сессия завершена, команда не отправлена`);
    // Подстановки кнопок-команд (FR-12003) здесь не раскрываются: нераскрытое в сессию не уходит.
    if (PLACEHOLDER.test(action.text)) return say(`${action.label}: подстановки в предложенных кнопках не раскрываются, текст не отправлен`);
    running = true;
    const submit = action.submit === true && offer.ready;
    try {
      say('');
      await deps.write(action.text);
      if (submit) {
        await new Promise((resolve) => setTimeout(resolve, SUBMIT_DELAY_MS));
        if (deps.exited()) return say(`${action.label}: сессия завершилась, Enter не отправлен`);
        // За паузу агент мог спросить разрешение: Enter ответил бы за человека.
        if (!offer.ready) return say(`${action.label}: агент больше не ждёт реплики, Enter не отправлен`);
        await deps.write('\r');
      }
      deps.focus();
    } catch (error) {
      say(`${action.label}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      running = false;
    }
  }

  function button(action: OfferedAction, exited: boolean): HTMLElement {
    const sends = action.submit === true && offer.ready;
    const node = el('button', { type: 'button', className: `command-button suggested${sends ? '' : ' no-submit'}` });
    node.disabled = exited;
    node.title = ['Предложено моделью', action.description ?? '', action.text, sends ? '(нажатие отправит текст с Enter)' : '(текст вставляется без Enter)'].filter(Boolean).join('\n');
    node.append(el('span', { className: 'label', textContent: `✦ ${action.label}` }), el('span', { className: 'reply', textContent: action.text }));
    node.addEventListener('click', () => void run(action));
    return node;
  }

  return {
    element,
    show(next) {
      offer = next;
      const exited = deps.exited();
      const key = JSON.stringify([next, exited]);
      if (key === rendered) return;
      rendered = key;
      buttons.replaceChildren(...next.actions.map((action) => button(action, exited)));
      const hidden = next.actions.length === 0;
      if (hidden === element.hidden) return;
      element.hidden = hidden;
      deps.layout();
    },
    dispose: () => clearTimeout(timer),
  };
}
