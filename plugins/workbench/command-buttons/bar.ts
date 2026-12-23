// Полоса кнопок-команд без интерфейса: состав, замечания, нажатие. Перенос src/renderer/command-bar.ts ai-cyborg; рисует полосу `sessions` (`cyborg.session-bar`).
// Консольную кнопку полоса в сессию не пишет: нажатие отдаётся движку действий (`run`), он проверяет, спрашивает человека и исполняет.

import type { SessionBarDraft, SessionBarExpanded, SessionBarItem, SessionBarState } from '@cyborg-plugins/contracts';
import { resolveActions } from './action-layers.ts';
import type { RunMode } from './actions.ts';
import { expandCommand, modeSignRefusal, placeholdersOf, PROJECT_ENTER_NOTE, PROJECT_PREFIX_REASON, startsAsCommand, type ActionsConfig, type ButtonPlace, type CommandButton, type CommandsConfig, type FileLayer, type Placeholder, type PlaceholderValues } from './commands.ts';
import type { ButtonsNotice } from './service.ts';

export const SUBMIT_DELAY_MS = 150;
export const SAID_MS = 8000;
/** Кнопка настройки набора в конце полосы; подпись пользовательской кнопки не начинается с управляющего символа. */
export const EDIT_ITEM = '\u0000edit';
/** Пункты меню кнопки (за префиксом - подпись) и кнопки уведомления о записи сессии. */
export const CHANGE_ITEM = '\u0000change:';
export const OFF_ITEM = '\u0000off:';
export const UNDO_ITEM = '\u0000undo';
export const NOTICE_EDIT_ITEM = '\u0000notice-edit';
export const CLOSE_ITEM = '\u0000close';

/** С чем открыть окно «Кнопки». */
export interface WindowRequest {
  readonly layer?: FileLayer;
  readonly place?: ButtonPlace;
  readonly label?: string;
  /** Новая кнопка из предложенной моделью. */
  readonly draft?: SessionBarDraft;
}

/** Ключ пометки «новая»: тот же, что у строки окна. */
export const freshKey = (place: string, label: string): string => `${place}:${label.trim().toLowerCase()}`;

/** Кнопка полосы; у консольной - режим запуска; `held` - Enter придержан из-за слоя проекта. */
export type BarButton = CommandButton & { readonly console?: RunMode; readonly held?: boolean };

export interface BarDeps {
  readonly mac: boolean;
  /** Консольная кнопка; ответ - отказ с причиной. */
  run?(sessionId: string, label: string): Promise<string | undefined>;
  /** Сессия завершена: команда в неё не уходит. */
  isExited(sessionId: string): boolean;
  /** Запись в терминал сессии, как с клавиатуры. */
  send(sessionId: string, text: string): Promise<void>;
  /** Значения подстановок; отказ - исключение с причиной. */
  values(sessionId: string, needs: Placeholder[]): Promise<PlaceholderValues>;
  /** Полоса изменилась: вид перечитает. */
  changed(): void;
  openWindow(request: WindowRequest): void;
  /** Выключить кнопку в слое проекта без окна. */
  disable(label: string): Promise<{ error?: string }>;
  /** Отменить запись сессии. */
  undo(id: number): Promise<{ error?: string }>;
}

interface Said {
  readonly text: string;
  readonly warn: boolean;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const titleOf = (button: BarButton): string =>
  [
    button.hotkey ?? '',
    button.description ?? '',
    button.text,
    button.console ? `(консольная команда, ${button.console === 'terminal' ? 'в окне терминала' : 'в фоне'})` : button.submit ? '' : '(текст вставляется без Enter)',
  ]
    .filter(Boolean)
    .join('\n');

const VERBS = { added: 'добавила кнопку', changed: 'изменила кнопку', disabled: 'выключила кнопку', enabled: 'включила кнопку' } as const;

const announceText = (notice: ButtonsNotice): string =>
  `Сессия ${VERBS[notice.verb]} «${notice.label}»${notice.hotkey ? ` (${notice.hotkey})` : ''}${notice.took?.length ? `; сочетание взято у ${notice.took.map((t) => `«${t}»`).join(', ')}` : ''}`;

export class CommandBar {
  readonly #deps: BarDeps;
  #commands: BarButton[] = [];
  /** Подписи кнопок набора воркспейса: перед первой из них (после общих) - разделитель. */
  #own = new Set<string>();
  /** Подписи кнопок, чей текст пришёл из файла проекта. */
  #projectText = new Set<string>();
  /** Есть проект: без него выключать кнопку в проекте негде. */
  #hasProject = false;
  /** Что сделала сессия: держится, пока не закроют или не придёт следующее (FR-12014). */
  readonly #announced = new Map<string, ButtonsNotice>();
  /** Кнопки, записанные сессией, которых человек ещё не видел. */
  readonly #fresh = new Set<string>();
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
  get commands(): readonly BarButton[] {
    return this.#commands;
  }

  /** Замечания к текущим файлам и к сочетаниям. */
  get problems(): readonly string[] {
    return [...this.#problems, ...this.#keyProblems];
  }

  /** Новый набор; тот же самый ничего не меняет и отвечает false. */
  setConfig(config: CommandsConfig & Partial<ActionsConfig> & { projectName?: string | null; workspaceProblem?: string }): boolean {
    const hasProject = typeof config.projectName === 'string';
    const key = JSON.stringify([
      config.global ?? null,
      config.globalProblem ?? null,
      config.workspace ?? null,
      config.workspaceProblem ?? null,
      hasProject,
      config.globalActions ?? null,
      config.globalActionsProblem ?? null,
      config.workspaceActions ?? null,
      config.workspaceActionsProblem ?? null,
    ]);
    if (key === this.#loaded) return false;
    this.#loaded = key;
    this.#hasProject = hasProject;
    const resolved = resolveActions({ globalActions: undefined, workspaceActions: undefined, ...config }, this.#deps.mac);
    const held = new Set(resolved.records.filter((r) => r.place === 'bar' && r.holdEnter).map((r) => r.label));
    this.#commands = resolved.bar
      .filter((r) => !r.disabled)
      .map((r): BarButton => ({
        label: r.label,
        text: r.text,
        submit: r.kind === 'console' ? true : r.submit && !held.has(r.label),
        ...(held.has(r.label) && { held: true }),
        ...(r.hotkey && !r.hotkeyLostTo && { hotkey: r.hotkey }),
        ...(r.description && { description: r.description }),
        ...(r.kind === 'console' && { console: r.mode ?? 'terminal' }),
      }));
    this.#own = new Set(resolved.bar.filter((r) => r.origin === 'workspace').map((r) => r.label));
    this.#projectText = new Set(resolved.bar.filter((r) => r.from.text === 'workspace').map((r) => r.label));
    this.#problems = [...(config.globalProblem ? [config.globalProblem] : []), ...(config.workspaceProblem ? [config.workspaceProblem] : []), ...resolved.problems];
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
    const announced = this.#announced.get(sessionId);
    const problems = this.problems;
    const notice = said
      ? { text: said.text, warn: said.warn }
      : announced
        ? { text: announceText(announced), actions: [{ id: UNDO_ITEM, label: 'Отменить' }, { id: NOTICE_EDIT_ITEM, label: 'Изменить…' }, { id: CLOSE_ITEM, label: '✕' }] }
        : problems.length
          ? { text: `Кнопки: замечаний ${String(problems.length)}`, title: problems.join('\n'), warn: true }
          : undefined;
    return {
      items: [
        ...this.#commands.map((button, index): SessionBarItem => {
          const before = this.#commands[index - 1];
          const separated = before !== undefined && this.#own.has(button.label) !== this.#own.has(before.label);
          const menu = [
            { id: `${CHANGE_ITEM}${button.label}`, label: `Изменить «${button.label}»…` },
            ...(this.#hasProject && !this.#own.has(button.label) ? [{ id: `${OFF_ITEM}${button.label}`, label: 'Выключить в этом проекте' }] : []),
          ];
          return { id: button.label, label: button.label, title: titleOf(button), submit: button.submit, menu, ...(separated && { separated }), ...(this.#fresh.has(freshKey('bar', button.label)) && { fresh: true }) };
        }),
        { id: EDIT_ITEM, label: '⚙', title: 'Кнопки…', submit: true, always: true },
      ],
      ...(notice && { notice }),
    };
  }

  /** Сессия сама добавила, изменила или выключила кнопку. */
  announce(sessionId: string, notice: ButtonsNotice): void {
    this.#announced.set(sessionId, notice);
    if (notice.verb === 'added' || notice.verb === 'changed') this.#fresh.add(freshKey(notice.place, notice.label));
    this.#say(sessionId, null);
  }

  /** Ключи кнопок с пометкой «новая»: их показывает и окно. */
  get fresh(): readonly string[] {
    return [...this.#fresh];
  }

  /** Человек увидел кнопку (навёл на неё или открыл в окне). */
  seen(key: string): void {
    if (this.#fresh.delete(key)) this.#deps.changed();
  }

  /** Служебные пункты полосы; `false` - это не они, а подпись кнопки. */
  async #service(sessionId: string, itemId: string): Promise<boolean> {
    if (!itemId.startsWith('\u0000')) return false;
    const announced = this.#announced.get(sessionId);
    if (itemId === EDIT_ITEM) this.#deps.openWindow({});
    else if (itemId.startsWith(CHANGE_ITEM)) this.#deps.openWindow({ place: 'bar', label: itemId.slice(CHANGE_ITEM.length) });
    else if (itemId.startsWith(OFF_ITEM)) {
      const label = itemId.slice(OFF_ITEM.length);
      const reply = await this.#deps.disable(label);
      if (reply.error) this.#say(sessionId, `${label}: ${reply.error}`, true);
    } else if (itemId === NOTICE_EDIT_ITEM) {
      if (announced) this.#deps.openWindow({ layer: announced.layer === 'all' ? 'global' : 'workspace', place: announced.place, label: announced.label });
    } else if (itemId === CLOSE_ITEM) {
      this.#announced.delete(sessionId);
      this.#deps.changed();
    } else if (itemId === UNDO_ITEM && announced) {
      this.#announced.delete(sessionId);
      this.#deps.changed();
      const reply = await this.#deps.undo(announced.undo);
      if (reply.error) this.#say(sessionId, reply.error, true);
    }
    return true;
  }

  /** Подстановки (FR-12003): значения ищутся только для тех, что есть в тексте; значения нет или оно небезопасно - причина, текст не уходит. */
  async expand(sessionId: string, text: string): Promise<SessionBarExpanded> {
    const needs = placeholdersOf(text);
    try {
      const out = expandCommand(text, needs.length ? await this.#deps.values(sessionId, needs) : {});
      return out.ok ? { text: out.text } : { reason: out.reason };
    } catch (error) {
      return { reason: messageOf(error) };
    }
  }

  /** «Сохранить как кнопку…» у предложенной моделью (FR-12011): форма новой кнопки в слое проекта, без проекта - в общем. Сочетания у неё нет. */
  draft(button: SessionBarDraft): void {
    const { label, text, submit, description } = button;
    this.#deps.openWindow({ layer: this.#hasProject ? 'workspace' : 'global', place: 'bar', draft: { label, text, submit, ...(description !== undefined && { description }) } });
  }

  async press(sessionId: string, label: string): Promise<void> {
    if (await this.#service(sessionId, label)) return;
    const button = this.#commands.find((c) => c.label === label);
    if (!button || this.#running.has(sessionId)) return;
    if (button.console) {
      const refused = this.#deps.run ? await this.#deps.run(sessionId, button.label) : 'консольные команды недоступны';
      this.#say(sessionId, refused === undefined ? null : `${button.label}: ${refused}`, true);
      return;
    }
    const { isExited, send } = this.#deps;
    if (isExited(sessionId)) {
      this.#say(sessionId, `${button.label}: сессия завершена, команда не отправлена`, true);
      return;
    }
    const fromProject = this.#projectText.has(button.label);
    if (fromProject && startsAsCommand(button.text)) {
      this.#say(sessionId, `${button.label}: ${PROJECT_PREFIX_REASON}`, true);
      return;
    }
    this.#running.add(sessionId);
    try {
      const needs = placeholdersOf(button.text);
      if (needs.length) this.#say(sessionId, `${button.label}: ищу ${needs.map((n) => `{${n}}`).join(', ')}…`, false);
      const out = await this.expand(sessionId, button.text);
      if (isExited(sessionId)) {
        this.#say(sessionId, `${button.label}: сессия завершилась, команда не отправлена`, true);
        return;
      }
      if ('reason' in out) {
        this.#say(sessionId, `${button.label}: ${out.reason}`, true);
        return;
      }
      // Текст может начинаться с подставленного значения: судится итог.
      const refused = modeSignRefusal(out.text, button.text, fromProject);
      if (refused !== null) {
        this.#say(sessionId, `${button.label}: ${refused}`, true);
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
      this.#say(sessionId, button.held ? `${button.label}: ${PROJECT_ENTER_NOTE}` : null, true);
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
