// Сочетания кнопок - в общем реестре ядра (`ctx.keys.register`), поэтому с сочетаниями других плагинов они не пересекаются молча.
// Условия закрытого списка (FR-12002): не по повтору, не при открытом диалоге, не в поле ввода (терминал полем не считается).
// «Только для сессии на экране» ядро условием `visible` выразить не может (у плагина нет своего вида): сочетания регистрируются,
// пока `sessions` сообщает сессию на экране, и снимаются, когда её нет.

import type { Disposable, PluginKeys } from '@cyborg-harness/contracts';
import type { CommandButton } from './commands.ts';

export const PRESS_COMMAND = 'command-buttons.press';

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class Hotkeys {
  readonly #keys: PluginKeys;
  #registered: Disposable[] = [];
  #applied = '';
  #chain: Promise<readonly string[]> = Promise.resolve([]);

  constructor(keys: PluginKeys) {
    this.#keys = keys;
  }

  /** Приводит регистрации к набору; отвечает замечаниями о занятых сочетаниях. Вызовы идут по очереди. */
  apply(commands: readonly CommandButton[]): Promise<readonly string[]> {
    const next = this.#chain.then(
      () => this.#apply(commands),
      () => this.#apply(commands),
    );
    this.#chain = next;
    return next;
  }

  #problems: string[] = [];

  async #apply(commands: readonly CommandButton[]): Promise<readonly string[]> {
    const wanted = commands.flatMap((c) => (c.hotkey ? [{ key: c.hotkey, label: c.label }] : []));
    const stamp = JSON.stringify(wanted);
    if (stamp === this.#applied) return this.#problems;
    for (const one of this.#registered.splice(0)) await one.dispose();
    this.#problems = [];
    for (const { key, label } of wanted) {
      try {
        const registration = await this.#keys.register({ key, command: PRESS_COMMAND, args: [label], when: { repeat: false, dialog: false, input: 'not-text' } });
        this.#registered.push(registration);
        if (!registration.active) {
          this.#problems.push(`«${label}»: сочетание ${key} занято${registration.winner ? ` (${registration.winner})` : ''}`);
        }
      } catch (error) {
        this.#problems.push(`«${label}»: сочетание ${key} не зарегистрировано: ${messageOf(error)}`);
      }
    }
    this.#applied = stamp;
    return this.#problems;
  }
}
