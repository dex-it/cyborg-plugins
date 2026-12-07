// Полоса кнопок-команд без интерфейса: состав, замечания, нажатие. Перенос src/renderer/command-bar.ts ai-cyborg; рисует полосу `sessions` (`cyborg.session-bar`).

import type { SessionBarState } from '@cyborg-plugins/contracts';
import { expandCommand, placeholdersOf, resolveBar, type CommandButton, type CommandsConfig, type Placeholder, type PlaceholderValues } from './commands.ts';

export const SUBMIT_DELAY_MS = 150;
export const SAID_MS = 8000;
/** Кнопка настройки набора в конце полосы; подпись пользовательской кнопки не начинается с управляющего символа. */
export const EDIT_ITEM = '\u0000edit';

export interface BarDeps {
  readonly mac: boolean;
  /** Сессия завершена: команда в неё не уходит. */
  isExited(sessionId: string): boolean;
  /** Запись в терминал сессии, как с клавиатуры. */
  send(sessionId: string, text: string): Promise<void>;
  /** Значения подстановок; отказ - исключение с причиной. */
  values(sessionId: string, needs: Placeholder[]): Promise<PlaceholderValues>;
  /** Полоса изменилась: вид перечитает. */
  changed(): void;
}

interface Said {
  readonly text: string;
  readonly warn: boolean;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const titleOf = (button: CommandButton): string =>
  [button.hotkey ?? '', button.description ?? '', button.text, button.submit ? '' : '(текст вставляется без Enter)'].filter(Boolean).join('\n');

export class CommandBar {
  readonly #deps: BarDeps;
  #commands: CommandButton[] = [];
  /** Подписи кнопок набора воркспейса: перед первой из них (после общих) - разделитель. */
  #own = new Set<string>();
  #problems: string[] = [];
  /** Замечания реестра клавиш: сочетание занято другим плагином или окном. */
  #keyProblems: string[] = [];
  #loaded = '';
  readonly #said = new Map<string, Said>();
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #running = new Set<string>();

  constructor(deps: BarDeps) {
    this.#deps = deps;
    this.setConfig({ global: undefined, workspace: undefined });
  }

  /** Кнопки на полосе по порядку. */
  get commands(): readonly CommandButton[] {
    return this.#commands;
  }

  /** Замечания к текущим файлам и к сочетаниям. */
  get problems(): readonly string[] {
    return [...this.#problems, ...this.#keyProblems];
  }

  /** Новый набор; тот же самый ничего не меняет и отвечает false. */
  setConfig(config: CommandsConfig): boolean {
    const key = JSON.stringify([config.global ?? null, config.globalProblem ?? null, config.workspace ?? null]);
    if (key === this.#loaded) return false;
    this.#loaded = key;
    const resolved = resolveBar(config, this.#deps.mac);
    this.#commands = resolved.buttons;
    this.#own = new Set(resolved.rows.filter((r) => r.origin === 'workspace').map((r) => r.label));
    this.#problems = [...(config.globalProblem ? [config.globalProblem] : []), ...resolved.problems];
    this.#deps.changed();
    return true;
  }

  setKeyProblems(problems: readonly string[]): void {
    if (problems.join('\n') === this.#keyProblems.join('\n')) return;
    this.#keyProblems = [...problems];
    this.#deps.changed();
  }

  state(sessionId: string): SessionBarState {
    const said = this.#said.get(sessionId);
    const problems = this.problems;
    const notice = said
      ? { text: said.text, warn: said.warn }
      : problems.length
        ? { text: `Кнопки: замечаний ${String(problems.length)}`, title: problems.join('\n'), warn: true }
        : undefined;
    return {
      items: [
        ...this.#commands.map((button, index) => {
          const before = this.#commands[index - 1];
          const separated = before !== undefined && this.#own.has(button.label) !== this.#own.has(before.label);
          return { id: button.label, label: button.label, title: titleOf(button), submit: button.submit, ...(separated && { separated }) };
        }),
        { id: EDIT_ITEM, label: '⚙', title: 'Кнопки…', submit: true, always: true },
      ],
      ...(notice && { notice }),
    };
  }

  async press(sessionId: string, label: string): Promise<void> {
    const button = this.#commands.find((c) => c.label === label);
    if (!button || this.#running.has(sessionId)) return;
    const { isExited, send, values } = this.#deps;
    if (isExited(sessionId)) {
      this.#say(sessionId, `${button.label}: сессия завершена, команда не отправлена`, true);
      return;
    }
    this.#running.add(sessionId);
    try {
      const needs = placeholdersOf(button.text);
      let found: PlaceholderValues = {};
      if (needs.length) {
        this.#say(sessionId, `${button.label}: ищу ${needs.map((n) => `{${n}}`).join(', ')}…`, false);
        found = await values(sessionId, needs);
      }
      if (isExited(sessionId)) {
        this.#say(sessionId, `${button.label}: сессия завершилась, команда не отправлена`, true);
        return;
      }
      const out = expandCommand(button.text, found);
      if (!out.ok) {
        this.#say(sessionId, `${button.label}: ${out.reason}`, true);
        return;
      }
      await send(sessionId, out.text);
      if (button.submit) {
        // Enter отдельной записью: пакет «текст и Enter» TUI вправе принять за вставку, где Enter - перевод строки, а не отправка.
        await new Promise((resolve) => setTimeout(resolve, SUBMIT_DELAY_MS));
        if (isExited(sessionId)) {
          this.#say(sessionId, `${button.label}: сессия завершилась, Enter не отправлен`, true);
          return;
        }
        await send(sessionId, '\r');
      }
      this.#say(sessionId, null);
    } catch (error) {
      this.#say(sessionId, `${button.label}: ${messageOf(error)}`, true);
    } finally {
      this.#running.delete(sessionId);
    }
  }

  dispose(): void {
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
  }

  /** Сообщение у полосы сессии; null - убрать. Отказ гаснет сам: застрявшая фраза вводила бы в заблуждение. */
  #say(sessionId: string, text: string | null, warn = false): void {
    clearTimeout(this.#timers.get(sessionId));
    this.#timers.delete(sessionId);
    if (text === null) this.#said.delete(sessionId);
    else this.#said.set(sessionId, { text, warn });
    this.#deps.changed();
    if (text !== null && warn) {
      this.#timers.set(
        sessionId,
        setTimeout(() => {
          this.#said.delete(sessionId);
          this.#timers.delete(sessionId);
          this.#deps.changed();
        }, SAID_MS),
      );
    }
  }
}
