import type { AgentEvent } from '@cyborg-harness/contracts';
import { MCP_SERVER, SESSION_ID } from './args.ts';

/**
 * Хук дописывает JSON события со своего stdin в файл сессии: Claude Code не оборачивается.
 * Код выхода всегда 0: код 2 у `PreToolUse` запрещает вызов, а недоступный файл событий не должен останавливать сессию.
 */
export const HOOK_COMMAND = '{ cat; echo; } >> "$CYBORG_EVENTS" || true';
// Упавший инструмент шлёт PostToolUseFailure, а не PostToolUse: без него ход из одних отказов выглядел бы простоем.
export const HOOK_EVENTS: readonly string[] = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'SubagentStop', 'Stop', 'Notification'];
/** Пауза после Stop, в течение которой сессия обязана молчать, чтобы «ждёт» было объявлено. */
export const STOP_QUIET_MS = 30_000;

/** Вызов инструмента закончен, успешно или нет: сессия (или её субагент) работает. */
export const isToolEnd = (name: string | undefined): boolean => name === 'PostToolUse' || name === 'PostToolUseFailure';
/** Начало или конец вызова инструмента: такому хуку нужен `matcher`. */
export const isToolEvent = (name: string | undefined): boolean => name === 'PreToolUse' || isToolEnd(name);
/** Начало запроса в событии `prompt`: не длиннее этого (cyborg.agent 1.2). */
export const MAX_PROMPT = 2000;
// Вызовы-контейнеры сами человека не спрашивают, а вызовы внутри них дают свои PreToolUse: держать ввод всё время REPL или субагента незачем.
const CONTAINER_TOOLS: ReadonlySet<string> = new Set(['REPL', 'Poll', 'Agent', 'Task']);

/** Событие хука Claude Code, как оно лежит в файле сессии. */
export interface HookEvent {
  hook_event_name?: string;
  /** Номер разговора Claude Code: имя журнала и аргумент `--resume`. */
  session_id?: string;
  cwd?: string;
  tool_name?: string;
  /** Связывает PreToolUse вызова с его PostToolUse или PostToolUseFailure. */
  tool_use_id?: string;
  /** Текст запроса у UserPromptSubmit. */
  prompt?: string;
  notification_type?: string;
  last_assistant_message?: string;
  /** Есть у событий инструментов субагента, в том числе фонового, который работает после Stop главного хода. */
  agent_id?: string;
  background_tasks?: unknown[];
  session_crons?: unknown[];
}

/**
 * Инструменты сервера cyborg без вопроса на вызов, поимённо: `set_task` только подписывает сессию для соседок (`AUTO_ALLOWED_TOOLS` ai-cyborg),
 * `suggest_actions` только показывает кнопки, нажимает их человек. Остальное, в том числе новый инструмент любого поставщика `cyborg.agent-tool`,
 * Claude Code спрашивает (FR-15 ai-cyborg, D-11). Тот же список у демона SSH-хоста (`REMOTE_AUTO_ALLOWED`), тест сверяет их.
 */
export const AUTO_ALLOWED_TOOLS: readonly string[] = ['set_task', 'suggest_actions'].map((tool) => `mcp__${MCP_SERVER}__${tool}`);

/** Содержимое `--settings`: хуки и разрешения. Режим разрешений человека не меняется: больше ничего не разрешается и не запрещается (SAD 3.7). */
export function hookSettings(): { hooks: Record<string, unknown[]>; permissions: { allow: string[]; ask: string[] } } {
  return {
    hooks: Object.fromEntries(HOOK_EVENTS.map((event) => [event, [{ ...(isToolEvent(event) ? { matcher: '*' } : {}), hooks: [{ type: 'command', command: HOOK_COMMAND }] }]])),
    // `ask` сильнее `allow`, в том числе правил самого человека на весь сервер: закрытие пункта паспорта пишет в репозиторий (паспорт, NFR-20002),
    // запись кнопок остаётся надолго (FR-15012 ai-cyborg, D-29) - и то и другое человек подтверждает в терминале.
    permissions: { allow: [...AUTO_ALLOWED_TOOLS], ask: ['close_passport_item', 'add_button', 'update_button', 'disable_button'].map((tool) => `mcp__${MCP_SERVER}__${tool}`) },
  };
}

// Белый список: новый тип Notification не уведомляет, а текст зависит только от типа - ответ и запрос на экран блокировки не попадают (D-07).
const WAITING: ReadonlyMap<string, string> = new Map([
  ['permission_prompt', 'Просит разрешение'],
  ['elicitation_dialog', 'Задаёт вопрос'],
  ['elicitation_url_dialog', 'Задаёт вопрос'],
  ['agent_needs_input', 'Ждёт ответа'],
  ['quota_auto_resume_stale', 'Остановилась на лимите'],
  ['quota_auto_resume_disabled', 'Остановилась на лимите'],
]);

/** Сессия ждёт человека: ход закончен либо Claude Code стоит на вопросе, разрешении или лимите; иначе `null`. */
export function waitingReason(hook: HookEvent): string | null {
  if (hook.hook_event_name === 'Stop') {
    if (hook.background_tasks?.length || hook.session_crons?.length) return null;
    return 'Ход завершён, ждёт ответа';
  }
  if (hook.hook_event_name !== 'Notification') return null;
  return WAITING.get(hook.notification_type ?? '') ?? null;
}

/**
 * Одно событие хука - не более одного события контракта; смена cwd идёт перед ним.
 * Событие, которое состояние сессии не меняет (`idle_prompt`, инструмент субагента, служебные типы), контракта не получает.
 */
export function translate(hook: HookEvent, cwd: string | undefined): AgentEvent[] {
  const out: AgentEvent[] = hook.cwd && hook.cwd !== cwd ? [{ type: 'cwd', cwd: hook.cwd }] : [];
  const name = hook.hook_event_name;
  if (name === 'UserPromptSubmit') {
    out.push({ type: 'prompt', ...(typeof hook.prompt === 'string' && { text: hook.prompt.slice(0, MAX_PROMPT) }) });
  } else if (name === 'SessionStart') {
    // id уходит в argv `--resume` и в state воркспейса: чужая форма не доходит ни туда, ни туда.
    if (typeof hook.session_id === 'string' && SESSION_ID.test(hook.session_id)) out.push({ type: 'session', resumeId: hook.session_id });
  } else if (name === 'Stop') {
    const background = (hook.background_tasks?.length ?? 0) > 0 || (hook.session_crons?.length ?? 0) > 0;
    out.push({ type: 'turnEnd', background, ...(typeof hook.last_assistant_message === 'string' && { text: hook.last_assistant_message }) });
  } else if (name === 'Notification') {
    const reason = waitingReason(hook);
    if (reason !== null) out.push({ type: 'waiting', reason });
  } else if (isToolEvent(name) && !hook.agent_id) {
    // Начало вызова - тоже работа (FR-15005): ход без запроса человека и продолжение после разрешения видны сразу. Фоновый субагент хода главной модели не меняет.
    out.push({ type: 'activity', ...(typeof hook.tool_name === 'string' && { tool: hook.tool_name }) });
  }
  return out;
}

export interface InputGate {
  note(hook: HookEvent): void;
  /** Строка ввода claude примет текст и Enter: ни диалога разрешения, ни вопроса на экране быть не может. */
  accepts(): boolean;
}

/**
 * Вызовы инструментов в полёте по хукам: диалог разрешения и вопрос открываются только внутри вызова, после его PreToolUse (FR-15005, D-26 ai-cyborg).
 * Отказ и Esc не дают Post*: зависший вызов снимают конец хода, конец субагента или простой; UserPromptSubmit не снимает - его шлёт и фоновая задача.
 */
export function inputGate(): InputGate {
  let started = false;
  let asking = false;
  /** id вызова -> субагент; пустая строка - главная модель. */
  const calls = new Map<string, string>();
  const drop = (agent: string): void => {
    for (const [id, owner] of calls) if (owner === agent) calls.delete(id);
  };
  return {
    note(hook) {
      const name = hook.hook_event_name;
      const agent = hook.agent_id ?? '';
      const call = hook.tool_use_id ?? `?${agent}`;
      // Любой хук, кроме уведомления, значит «claude загрузился»; первым приходит SessionStart.
      if (name !== undefined && name !== 'Notification') started = true;
      // Сжатие контекста (SessionStart посреди хода) открытых вызовов не снимает.
      if (name === 'SessionStart' || name === 'UserPromptSubmit') {
        asking = false;
      } else if (isToolEvent(name)) {
        asking = false;
        if (isToolEnd(name)) calls.delete(call);
        else if (!CONTAINER_TOOLS.has(hook.tool_name ?? '')) calls.set(call, agent);
      } else if (name === 'SubagentStop') {
        drop(agent);
      } else if (name === 'Stop') {
        asking = false;
        // Без фоновых задач не работает ни один субагент.
        if ((hook.background_tasks?.length ?? 0) === 0) calls.clear();
        else drop('');
      } else if (name === 'Notification') {
        if (hook.notification_type === 'idle_prompt') {
          asking = false;
          calls.clear();
        } else if (WAITING.has(hook.notification_type ?? '')) asking = true;
      }
    },
    accepts: () => started && !asking && calls.size === 0,
  };
}

export interface QuietStop {
  readonly listener: (event: AgentEvent) => void;
  /** Любое событие хука, в том числе не дошедшее до контракта, отменяет отложенное «ждёт». */
  touch(): void;
  dispose(): void;
}

// Чужой Stop-хук может продолжить ход: «ждёт» после Stop объявляется, только если сессия молчит quietMs.
export function waitAfterStop(listener: (event: AgentEvent) => void, quietMs: number): QuietStop {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dispose = (): void => {
    clearTimeout(timer);
    timer = undefined;
  };
  return {
    listener: (event) => {
      dispose();
      listener(event);
      if (event.type === 'turnEnd' && !event.background) {
        timer = setTimeout(() => {
          timer = undefined;
          listener({ type: 'waiting', reason: 'Ход завершён, ждёт ответа' });
        }, quietMs);
      }
    },
    touch: dispose,
    dispose,
  };
}
