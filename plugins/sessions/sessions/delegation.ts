import type { AgentEvent, SessionAction } from '@cyborg-harness/contracts';
import { cleanMessage } from './args.ts';
import { SUBMIT_DELAY_MS } from './input.ts';
import type { ChildSessions } from './child-sessions.ts';
import { numberInTitle, Numbers } from './numbers.ts';
import type { Registry, Tab } from './registry.ts';
import type { SessionContext } from './tab-info.ts';
import { childExitText, REPORT_ACCEPTED, REPORTED_ERROR, reportNote, reportText, SLEPT_NOTE, sleptText } from './report.ts';
import type { PeerInfo, ReportArgs, SayResult, SessionKind, SessionState, DeclaredTask } from './tools.ts';

// Сведения о сессиях, нужные инструментам делегирования: номер `CC<n>`, состояние по событиям агента (FR-15005), очередь сообщений работающей вкладке (FR-15008),
// родитель и «семья», итог дочерней (FR-15010). Перенос части src/main/sessions.ts и session-state.ts ai-cyborg. Состояние только в памяти плагина;
// в документ вкладки уходят лишь родитель и семья (метка и цвет вкладки: рисует вид).

/**
 * Тишина, которую сессия должна выдержать после события, прежде чем ей отдадут сообщение из очереди: чужой Stop-хук мог продолжить ход.
 * Только у поставщика без признака ввода (cyborg.agent 1.2): с признаком о тишине решает он сам.
 */
export const OUTBOX_QUIET_MS = 2000;
/** Запрос сессии в list_sessions обрезается до этой длины (`PROMPT_MAX` ai-cyborg). */
const PROMPT_MAX = 300;

export function clipPrompt(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > PROMPT_MAX ? `${line.slice(0, PROMPT_MAX - 1)}…` : line;
}

/** Причина `waiting`, которой агенты (agent-claude-code, remote-sessions) объявляют затихший конец хода: это не вопрос человеку. Тест сверяет строку с их кодом. */
export const TURN_OVER_REASON = 'Ход завершён, ждёт ответа';

/** Откуда сессия: открыта человеком (пусто) или другой сессией. Хранится в документе вкладки, поэтому переживает перезапуск. */
export interface Lineage {
  /** id сессии-родителя. */
  readonly parent?: string;
  /** Номер родителя на момент открытия: подпись `↳N` остаётся и после закрытия родителя. */
  readonly parentNumber?: number;
  /** id корня семьи: цвет у всей семьи один, у самостоятельной сессии своя семья. */
  readonly family?: string;
}

interface Meta {
  readonly sessionId: string;
  readonly number: number;
  readonly dirs: readonly string[];
  readonly project: string | undefined;
  /** Только у вышедшей (state exited). */
  exitCode?: number;
  /** Задача со слов самой сессии (set_task); живёт с вкладкой. */
  declared?: DeclaredTask;
  /** Номер сессии, закрывающей эту вкладку инструментом. */
  closedBy?: number;
  cwd: string;
  state: SessionState;
  reason?: string | undefined;
  lastAnswer?: string;
  /** Сообщения других сессий, ждущие, когда сессия примет ввод: Enter не должен попасть в её запрос разрешения. */
  outbox: string[];
  /** Поставщик с признаком ввода (cyborg.agent 1.2): спросить его сейчас. Нет - пишем только между ходами. */
  ask?: () => Promise<boolean>;
  /** Последнее значение `onInput`: повод отдать очередь, а не разрешение писать. */
  accepts: boolean;
  /** Сколько раз было повода попробовать ещё: отказавшая запись повторяется только по новому поводу, а не по таймеру. */
  signals: number;
  /** Ход кончен, а сессия ждёт фоновую задачу или пробуждения. */
  background: boolean;
  /** Текст вставлен, а вызов инструмента начался раньше Enter: Enter уйдёт, когда ввод снова принимается. */
  submitPending: boolean;
  submitting: boolean;
  context: SessionContext;
  outboxTimer?: ReturnType<typeof setTimeout>;
  lastEventAt: number;
  delivering: boolean;
  lineage: Lineage;
  /** Итог этого круга работы сдан report_done; круг открывает следующий запрос. */
  reported: boolean;
  /** Последнее событие - конец хода: следующее «ждёт» от агента не вопрос человеку, а тот же конец хода. */
  turnOver: boolean;
  /** Номер разговора агента: первое событие и новый после /clear попадают в перечень дочерних. */
  resumeId?: string;
  /** Кнопки, предложенные инструментом поставщика (FR-12008): когда они снимаются - `offer`. */
  actions: readonly SessionAction[];
  /** Кнопки предложены в идущем ходу: его инструменты их не снимают, а конец хода без новых кнопок снимает кнопки прошлого. */
  fresh: boolean;
  /** Агент ждёт новой реплики: только тогда кнопка с `submit` отправляет Enter (контракт `cyborg.agent-tool`). */
  ready: boolean;
}

export interface DelegationDeps {
  registry: Registry;
  /** Выданные номера (`numbers.ts`); нет - счёт только этой делегации. */
  numbers?: Numbers;
  children: ChildSessions;
  log(message: string, level?: 'warn'): void;
  /** Сообщение виду плагина; ошибка доставки (вида нет) - не сбой. */
  announce(message: Record<string, unknown>): void;
  /** Название разговора или запрос сменились: вид перечитает подсказку вкладки. */
  contextChanged?(): void;
  /** Закрывает вкладку так же, как крестик: документ, процесс, метки, токен. */
  closeTab(tab: Tab): Promise<void>;
  /** Уведомление рабочего стола, когда итогу дочерней некому прийти (открывшей сессии нет); `sessionId` - вкладка, что остаётся в окне. */
  notify(title: string, body: string, sessionId?: string): void;
  /** Сессии задали вопрос: уведомление о её прошлом итоге снимается. */
  unnotify?(sessionId: string): void;
  /** Связи с хостом удалённой сессии `sid` сейчас нет. */
  offline?(sid: string): Promise<boolean>;
  /** Токен сессии больше не нужен. */
  revoke(sessionId: string): void;
  /** Название разговора и первый запрос из журнала агента; нет журнала (удалённая, другой агент) - `undefined`. */
  journal?(agent: string, cwd: string, resumeId: string): Promise<{ title?: string; task?: string } | undefined>;
  quietMs?: number;
}

const sameDirs = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && [...a].sort().join('\0') === [...b].sort().join('\0');

/** Плагин-агент удалённых сессий: его `launch` ведёт `ssh` к демону на хосте (`remote-sessions`). */
export const REMOTE_AGENT = 'remote-sessions';
/** Сколько удалённых вкладок помнится ради их позднего итога. */
const ORIGINS_MAX = 200;

/** Чем кончилась удалённая сессия: сообщает `remote-sessions` командой `sessions.remote-outcome`. */
export interface RemoteOutcome {
  /** `ended` - демон закрыл по лимиту или сбою запуска, `slept` - уснула по простою, `closed` - уборка после close кончилась позже, чем её ждали. */
  readonly kind: 'ended' | 'slept' | 'closed';
  readonly host: string;
  /** `ended`: причина, названная демоном. */
  readonly reason?: string;
  /** Отказ уборки клонов с путями на хосте. */
  readonly refusal?: string;
}

/** Кому нести итог удалённой сессии: переживает выход `ssh` вкладки, когда остальное о ней уже забыто. */
interface RemoteOrigin {
  readonly number: number;
  readonly parent: string | undefined;
  /** Сессии, вызвавшие закрытие: им уходит поздний отказ уборки. */
  readonly closers: Set<string>;
}

/** Удалённая сессия за вкладкой: хост и идентификатор на нём (привязывает remote-sessions). */
export interface RemoteInfo {
  readonly host: string;
  readonly sid: string;
  /** Каталоги клонов на хосте (рабочий первым), как их сообщил `remote-sessions`; пока неизвестны - нет. */
  readonly roots?: readonly string[];
}

export class Delegation {
  private readonly metas = new Map<string, Meta>();
  private readonly remotes = new Map<string, RemoteInfo>();
  /** По идентификатору сессии на хосте. */
  private readonly origins = new Map<string, RemoteOrigin>();
  /** Идентификаторы удалённых сессий на хосте, чей хост в последний раз не ответил: сообщает remote-sessions. */
  private offline: ReadonlySet<string> = new Set();
  private readonly deps: DelegationDeps;
  private readonly quietMs: number;
  private readonly numbers: Numbers;

  constructor(deps: DelegationDeps) {
    this.deps = deps;
    this.numbers = deps.numbers ?? new Numbers();
    this.quietMs = deps.quietMs ?? OUTBOX_QUIET_MS;
    deps.registry.onRemoved((sessionId) => this.released(sessionId));
  }

  /** Номер, под которым вкладку знает модель: из заголовка, если свободен, иначе следующий за выданными. */
  private allocate(title: string): number {
    const taken = new Set([...this.metas.values()].map((m) => m.number));
    const wanted = numberInTitle(title);
    if (wanted === undefined || wanted <= 0 || taken.has(wanted)) return this.numbers.issue();
    this.numbers.seen(wanted);
    return wanted;
  }

  /** Вкладка появилась (новый запуск, восстановление или подхват оставленного pty). */
  attach(tab: Tab, lineage: Lineage = {}, adopted = false): number {
    const old = this.metas.get(tab.sessionId);
    if (old) this.stop(old);
    const meta: Meta = {
      sessionId: tab.sessionId,
      number: this.allocate(tab.title),
      dirs: tab.dirs,
      project: tab.project,
      cwd: tab.dirs[0] ?? '',
      // Подхваченная сессия: о её состоянии известно лишь то, что придёт дальше. Пока событий нет, ей не пишут (starting - отказ).
      state: 'starting',
      outbox: [],
      lastEventAt: Date.now(),
      delivering: false,
      accepts: false,
      signals: 0,
      background: false,
      submitPending: false,
      submitting: false,
      context: {},
      lineage: lineage.family === undefined ? { ...lineage, family: lineage.parent === undefined ? tab.sessionId : (this.metas.get(lineage.parent)?.lineage.family ?? lineage.parent) } : lineage,
      reported: false,
      turnOver: false,
      actions: [],
      fresh: false,
      ready: false,
    };
    this.metas.set(tab.sessionId, meta);
    if (tab.agent === REMOTE_AGENT && tab.resumeId !== undefined) this.remember(tab.resumeId, meta);
    if (adopted) this.deps.log(`${tab.title}: подхвачена как CC${String(meta.number)}, состояние станет известно по первому событию`);
    return meta.number;
  }

  /** Открытая из «Истории» заново поручившую не называет: остаётся прежняя, пока итог не пришёл. */
  private remember(sid: string, meta: Meta): void {
    const old = this.origins.get(sid);
    this.origins.delete(sid);
    this.origins.set(sid, { number: meta.number, parent: meta.lineage.parent ?? old?.parent, closers: old?.closers ?? new Set() });
    while (this.origins.size > ORIGINS_MAX) this.origins.delete(this.origins.keys().next().value as string);
  }

  /** Сессию на хосте закрывает инструментом сессия `caller`. */
  remoteClosing(sid: string, caller: string | undefined): void {
    if (caller !== undefined) this.origins.get(sid)?.closers.add(caller);
  }

  /** Закрытие уложилось в срок: позднего итога не будет. */
  remoteClosed(sid: string): void {
    this.origins.delete(sid);
  }

  /**
   * Итог удалённой сессии: открывшей - в очередь, а нет её (или вкладку открыл человек) - уведомлением; вкладка закрывается.
   * Поздний итог уборки уходит только вызвавшей закрытие и открывшей, и только с отказом: окно с ним показывает `remote-sessions`.
   */
  async remoteOutcome(sid: string, outcome: RemoteOutcome): Promise<void> {
    const origin = this.origins.get(sid);
    this.origins.delete(sid);
    const tag = origin?.number ?? sid.slice(0, 8);
    const title = `CC${String(tag)} · ${outcome.host}`;
    const toParent = (text: string): boolean => origin?.parent !== undefined && this.enqueue(origin.parent, text);
    if (outcome.kind === 'ended') {
      const report = { status: 'failed', summary: [outcome.reason, outcome.refusal].filter(Boolean).join('\n') };
      if (!toParent(reportText(tag, outcome.host, report))) this.deps.notify(title, reportNote(report));
    } else if (outcome.kind === 'slept') {
      if (!toParent(sleptText(tag, outcome.host))) this.deps.notify(title, SLEPT_NOTE);
    } else if (outcome.refusal !== undefined) {
      for (const to of new Set([...(origin?.closers ?? []), origin?.parent])) if (to !== undefined) this.enqueue(to, outcome.refusal);
    }
    for (const tab of this.deps.registry.all().filter((t) => t.agent === REMOTE_AGENT && t.resumeId === sid)) {
      // Забыта до закрытия: оно не должно ни идти на хост за уборкой (спящую это стёрло бы), ни считаться закрытием человеком.
      this.forget(tab.sessionId);
      await this.deps.closeTab(tab);
    }
  }

  /** Родитель и семья для новой вкладки; родителя уже нет - его id остаётся (метка), семья берётся как у него. */
  lineageOf(parent: string | undefined): Lineage {
    if (parent === undefined) return {};
    const meta = this.metas.get(parent);
    return { parent, ...(meta !== undefined && { parentNumber: meta.number }), family: meta?.lineage.family ?? parent };
  }

  private stop(meta: Meta): void {
    clearTimeout(meta.outboxTimer);
    meta.outbox.length = 0;
    meta.submitPending = false;
    meta.delivering = false;
  }

  /** Поставщик сессии отвечает `acceptsInput`: с этого момента очередь идёт по его признаку. */
  useInput(sessionId: string, ask: () => Promise<boolean>): void {
    const meta = this.metas.get(sessionId);
    if (meta) meta.ask = ask;
  }

  /** `onInput` поставщика. */
  input(sessionId: string, accepts: boolean): void {
    const meta = this.metas.get(sessionId);
    if (!meta || meta.state === 'exited') return;
    meta.accepts = accepts;
    if (accepts) meta.signals++;
    this.schedule(meta);
  }

  /**
   * Процесс вышел сам, вкладка осталась: открывшая должна её видеть (`exited`) и закрыть, а не счесть пропавшей. Удалённая уходит как раньше:
   * её итог и судьбу ведёт демон на хосте. Токен отозван в любом случае.
   */
  exited(sessionId: string, code: number): void {
    const meta = this.metas.get(sessionId);
    if (!meta || this.remotes.has(sessionId) || !this.deps.registry.get(sessionId)) return this.forget(sessionId);
    // Кнопки модели не снимаются: вид держит их неактивными у вышедшей вкладки (FR-12008), нажатие не уходит.
    this.stop(meta);
    meta.state = 'exited';
    meta.exitCode = code;
    meta.reason = undefined;
    this.deps.revoke(sessionId);
    this.tellParent(meta, { code, released: false });
  }

  /**
   * Вкладку убрали: у идущей локальной дочерней открывшая узнаёт, кто закрыл (остальное снимет `forget` закрывающего или выход процесса).
   * Вышедшую забывает это место: о ней открывшей уже сказано, а процесса, который сообщил бы о выходе, больше нет.
   */
  private released(sessionId: string): void {
    const meta = this.metas.get(sessionId);
    if (!meta) return;
    if (meta.state === 'exited') this.forget(sessionId);
    else if (!this.remotes.has(sessionId)) this.tellParent(meta, { code: 0, released: true });
  }

  private tellParent(meta: Meta, exit: { code: number; released: boolean }): void {
    const parent = meta.lineage.parent;
    // Открывшей, закрывшей свою дочернюю, сообщение не нужно.
    if (this.disposed || parent === undefined || (meta.closedBy !== undefined && meta.closedBy === this.numberOf(parent))) return;
    this.enqueue(parent, childExitText(meta.number, { ...exit, closedBy: meta.closedBy }));
  }

  /** Сессию открыла другая сессия. */
  openedBySession(sessionId: string): boolean {
    return this.metas.get(sessionId)?.lineage.parent !== undefined;
  }

  /**
   * Перезапуск вкладки (FR-21016): открывшей не сообщают о выходе прежнего процесса - вкладка вернётся под ней же. `exited` - новый не открылся,
   * сообщение всё-таки уходит; `keep` - прежний не завершался.
   */
  hush(sessionId: string): { exited(): void; keep(): void } {
    const meta = this.metas.get(sessionId);
    const parent = meta?.lineage.parent;
    const number = parent === undefined ? undefined : this.numberOf(parent);
    if (!meta || number === undefined) return { exited: () => undefined, keep: () => undefined };
    meta.closedBy = number;
    return {
      exited: () => {
        delete meta.closedBy;
        this.tellParent(meta, { code: meta.exitCode ?? 0, released: false });
      },
      keep: () => void delete meta.closedBy,
    };
  }

  /** Вкладку закрывает сессия инструментом. */
  noteClosing(number: number, caller: number): void {
    const meta = this.byNumber(number);
    if (meta) meta.closedBy = caller;
  }

  /** Проект сессии (`cyborg.projects`). */
  projectOf(number: number): string | undefined {
    return this.byNumber(number)?.project;
  }

  /** Вкладка закрыта или запуск не удался: очередь пропадает, токен отозван. Номер освобождается. */
  forget(sessionId: string): void {
    const meta = this.metas.get(sessionId);
    if (meta) this.stop(meta);
    this.metas.delete(sessionId);
    this.remotes.delete(sessionId);
    this.deps.revoke(sessionId);
  }

  /** Вкладка - удалённая сессия: набор инструментов, хост в list_sessions, итог с хостом. Привязка живёт до `forget`. */
  /** Есть удалённые вкладки: спрашивать у remote-sessions о связи имеет смысл. */
  hasRemotes(): boolean {
    return this.remotes.size > 0;
  }

  /** Хосты, не отвечавшие в последний раз (по `sid` сессии на хосте); следующий `list_sessions` отметит их вкладки `link: offline`. */
  setOffline(sids: Iterable<string>): void {
    this.offline = new Set(sids);
  }

  setRemote(sessionId: string, remote: RemoteInfo): void {
    this.remotes.set(sessionId, remote);
  }

  remoteOf(sessionId: string): RemoteInfo | undefined {
    return this.remotes.get(sessionId);
  }

  /** Удалённая сессия по номеру вкладки. */
  remoteByNumber(number: number): { sessionId: string; remote: RemoteInfo } | undefined {
    const sessionId = this.sessionOf(number);
    const remote = sessionId === undefined ? undefined : this.remotes.get(sessionId);
    return sessionId === undefined || remote === undefined ? undefined : { sessionId, remote };
  }

  kindOf(number: number): SessionKind {
    return this.remoteByNumber(number) ? 'remote' : 'local';
  }

  numberOf(sessionId: string): number | undefined {
    return this.metas.get(sessionId)?.number;
  }

  sessionOf(number: number): string | undefined {
    for (const meta of this.metas.values()) if (meta.number === number) return meta.sessionId;
    return undefined;
  }

  private byNumber(number: number): Meta | undefined {
    const id = this.sessionOf(number);
    return id === undefined ? undefined : this.metas.get(id);
  }

  dirsOf(number: number): readonly string[] | null {
    return this.byNumber(number)?.dirs ?? null;
  }

  /** Открыта другой сессией (родитель мог уже закрыться: итог тогда уйдёт уведомлением). */
  isChild(number: number): boolean {
    return this.byNumber(number)?.lineage.parent !== undefined;
  }

  /** Данные для вида: номер, подпись, родитель и семья живых вкладок. */
  family(): { sessionId: string; doc: string; number: number; label: string; parent?: string; parentNumber?: number; family: string }[] {
    return [...this.metas.values()].flatMap((m) => {
      const tab = this.deps.registry.live(m.sessionId);
      if (!tab) return [];
      return [
        {
          sessionId: m.sessionId,
          doc: tab.doc,
          number: m.number,
          label: `CC${String(m.number)}${m.lineage.parentNumber !== undefined ? ` ↳${String(m.lineage.parentNumber)}` : ''}`,
          ...(m.lineage.parent !== undefined && { parent: m.lineage.parent }),
          ...(m.lineage.parentNumber !== undefined && { parentNumber: m.lineage.parentNumber }),
          family: m.lineage.family ?? m.sessionId,
        },
      ];
    });
  }

  /** Вкладки проекта вызывающей, она сама и вышедшие тоже. null - сессии нет либо она вышла. */
  peers(number: number): PeerInfo[] | null {
    const own = this.byNumber(number);
    if (!own || !this.deps.registry.live(own.sessionId)) return null;
    return [...this.metas.values()]
      // Без id проекта (вкладка из документа прежней версии) соседи - по набору каталогов запуска, как раньше.
      .filter((m) => (own.project !== undefined && m.project !== undefined ? m.project === own.project : sameDirs(m.dirs, own.dirs)))
      .filter((m) => (m.state === 'exited' ? this.deps.registry.get(m.sessionId) : this.deps.registry.live(m.sessionId)))
      .map((m) => ({
        id: m.number,
        dirs: m.dirs,
        cwd: m.cwd,
        state: m.state,
        ...(m.reason !== undefined && { reason: m.reason }),
        ...(m.exitCode !== undefined && { exitCode: m.exitCode }),
        ...m.declared,
        ...(m.context.title !== undefined && { title: m.context.title }),
        ...(m.context.first !== undefined && { task: m.context.first }),
        ...(m.context.last !== undefined && { lastPrompt: m.context.last }),
        ...(m.lastAnswer !== undefined && { lastAnswer: m.lastAnswer }),
        queued: m.outbox.length + (m.submitPending ? 1 : 0),
        ...(this.remotes.has(m.sessionId) && { host: this.remotes.get(m.sessionId)?.host ?? '', ...(this.offline.has(this.remotes.get(m.sessionId)?.sid ?? '') && { link: 'offline' as const }) }),
        ...(m.lineage.parentNumber !== undefined && { parent: m.lineage.parentNumber }),
      }));
  }

  setTask(number: number, task: DeclaredTask): void {
    const meta = this.byNumber(number);
    if (!meta || !this.deps.registry.live(meta.sessionId)) throw new Error('сессия завершена');
    meta.declared = task;
  }

  /** Событие агента: состояние для list_sessions по тем же правилам, что у хуков в ai-cyborg (session-state.ts, `track`). */
  event(tab: Tab, e: AgentEvent): void {
    const meta = this.metas.get(tab.sessionId);
    // Событие агента, дочитанное после выхода процесса, вышедшую не оживляет.
    if (!meta || meta.state === 'exited') return;
    meta.lastEventAt = Date.now();
    meta.signals++;
    const turnOver = meta.turnOver;
    meta.turnOver = false;
    this.offer(meta, e);
    switch (e.type) {
      case 'cwd':
        meta.cwd = e.cwd;
        break;
      case 'session':
        if (meta.state === 'starting') meta.state = 'waiting';
        // Разговор дочерней: первый и новый после /clear. Журнал Claude Code не знает, кто её открыл, «История» узнаёт из этого перечня.
        // Разговор удалённой лежит в журнале на хосте: в здешней «Истории» его нет, и помечать там нечего.
        if (meta.lineage.parent !== undefined && !this.remotes.has(tab.sessionId) && e.resumeId !== meta.resumeId) void this.deps.children.add(e.resumeId, (error) => this.deps.log(`перечень дочерних сессий: ${String(error)}`, 'warn'));
        meta.resumeId = e.resumeId;
        this.readJournal(tab, meta);
        break;
      case 'prompt': {
        this.deps.unnotify?.(tab.sessionId);
        meta.state = 'working';
        meta.reason = undefined;
        meta.reported = false;
        meta.background = false;
        // Служебная разметка (`<task-notification>` фоновой задачи) запросом не считается, как и в истории.
        const text = clipPrompt(e.text ?? '');
        if (text && !text.startsWith('<')) this.noteContext(meta, { ...(meta.context.first === undefined && { first: text }), last: text });
        break;
      }
      case 'activity':
        meta.state = 'working';
        meta.reason = undefined;
        meta.background = false;
        break;
      case 'turnEnd':
        meta.state = e.background ? 'working' : 'waiting';
        meta.reason = undefined;
        meta.turnOver = !e.background;
        meta.background = e.background;
        if (typeof e.text === 'string') meta.lastAnswer = e.text;
        this.readJournal(tab, meta);
        break;
      case 'waiting':
        // Тот же конец хода, объявленный после тишины (agent-claude-code): человека никто не ждёт с вопросом. Только он: запрос разрешения,
        // пришедший сразу после конца хода (ход продолжил чужой Stop-хук), - вопрос человеку, иначе Enter из очереди подтвердил бы его.
        // Незнакомый текст тоже вопрос: лишнее «asking» задерживает сообщение, лишнее «waiting» отвечает за человека.
        if (turnOver && e.reason === TURN_OVER_REASON) {
          meta.turnOver = true;
          break;
        }
        meta.state = 'asking';
        meta.reason = e.reason;
        meta.background = false;
        break;
    }
    this.schedule(meta);
  }

  /** Название и постановка берутся из журнала: у продолженной сессии задача была в прошлом запуске. */
  private readJournal(tab: Tab, meta: Meta): void {
    if (!this.deps.journal || meta.resumeId === undefined || this.remotes.has(meta.sessionId)) return;
    void this.deps.journal(tab.agent, meta.dirs[0] ?? '', meta.resumeId).then(
      (found) => this.noteContext(meta, { ...(found?.title && { title: found.title }), ...(found?.task && { first: clipPrompt(found.task) }) }),
      () => undefined,
    );
  }

  private noteContext(meta: Meta, change: SessionContext): void {
    if (Object.entries(change).every(([key, value]) => meta.context[key as keyof SessionContext] === value)) return;
    Object.assign(meta.context, change);
    this.deps.contextChanged?.();
  }

  /** Подсказка вкладки (`session:context`); пока сказать нечего - `undefined`. */
  contextOf(sessionId: string): SessionContext | undefined {
    const context = this.metas.get(sessionId)?.context;
    return context && Object.keys(context).length > 0 ? { ...context } : undefined;
  }

  /** Кнопки инструмента поставщика: хранятся у плагина и уходят виду. Вызов инструмента - работа агента, Enter за человека до конца хода не уходит. */
  setActions(meta: Meta | string, actions: readonly SessionAction[]): void {
    const target = typeof meta === 'string' ? this.metas.get(meta) : meta;
    if (!target || (target.actions.length === 0 && actions.length === 0)) return;
    target.actions = actions;
    if (actions.length > 0) {
      target.fresh = true;
      target.ready = false;
    }
    this.announceActions(target);
  }

  actionsOf(sessionId: string): { readonly actions: readonly SessionAction[]; readonly ready: boolean } {
    const meta = this.metas.get(sessionId);
    return { actions: meta?.actions ?? [], ready: meta?.ready ?? false };
  }

  private announceActions(meta: Meta): void {
    this.deps.announce({ type: 'actions', sessionId: meta.sessionId, actions: meta.actions, ...(meta.ready && meta.actions.length > 0 && { ready: true }) });
  }

  /**
   * Что событие агента делает с кнопками - те же случаи, что у `session:suggest` в ai-cyborg (src/main/sessions.ts, `apply`): запрос человека; работа
   * модели без запроса после конца хода (инструменты фонового субагента агент событием не делает); вопрос или разрешение (кнопка с `submit` отправила бы
   * Enter в чужой диалог); конец хода без новых кнопок. «Ждёт» после конца хода - тот же конец хода, а не вопрос.
   */
  private offer(meta: Meta, e: AgentEvent): void {
    const ready = meta.ready;
    let drop = false;
    switch (e.type) {
      case 'prompt':
        drop = true;
        meta.ready = false;
        break;
      case 'activity':
        drop = !meta.fresh;
        meta.ready = false;
        break;
      case 'turnEnd':
        drop = !meta.fresh;
        meta.fresh = false;
        meta.ready = !e.background;
        break;
      case 'waiting':
        if (e.reason === TURN_OVER_REASON) return;
        drop = true;
        meta.ready = false;
        break;
      default:
        return;
    }
    if (drop && meta.actions.length > 0) {
      meta.fresh = false;
      this.setActions(meta, []);
    } else if (meta.ready !== ready && meta.actions.length > 0) this.announceActions(meta);
  }

  /**
   * Примет ли сессия ввод сейчас. Без признака поставщика - только между ходами, ответ сразу; с ним спрашивается он (все следы, записанные к этому
   * моменту), и вопрос человеку, о котором уже пришло событие, сильнее ответа поставщика.
   */
  private open(meta: Meta): boolean | Promise<boolean> {
    const held = (): boolean => meta.state === 'asking' || meta.state === 'starting' || meta.state === 'exited';
    if (held()) return false;
    if (!meta.ask) return meta.state === 'waiting';
    return meta.ask().then(
      (accepts) => accepts && !held(),
      () => false,
    );
  }

  /**
   * Очередь отдаёт по сообщению: поставщику с признаком ввода - как только он принимает, остальным - когда сессия ждёт и молчит `quietMs`
   * (чужой Stop-хук мог продолжить ход).
   */
  private schedule(meta: Meta): void {
    clearTimeout(meta.outboxTimer);
    if (meta.ask) {
      if (!meta.accepts || meta.state === 'asking' || meta.state === 'starting' || meta.state === 'exited') return;
      if (meta.submitPending) {
        meta.outboxTimer = setTimeout(() => void this.submit(meta), 0);
        return;
      }
    } else if (meta.state !== 'waiting') return;
    if (meta.outbox.length === 0 || meta.delivering) return;
    meta.outboxTimer = setTimeout(
      () => {
        const text = meta.outbox.shift();
        if (text !== undefined) this.deliver(meta, text).catch(() => undefined);
      },
      meta.ask ? 0 : Math.max(0, meta.lastEventAt + this.quietMs - Date.now()),
    );
  }

  /** Сообщение от другой сессии: принимающей ввод - сразу, иначе в очередь; на вопросе и при запуске - отказ. */
  async say(number: number, text: string): Promise<SayResult> {
    const meta = this.byNumber(number);
    const check = (): void => {
      if (!meta || this.metas.get(meta.sessionId) !== meta || !this.deps.registry.live(meta.sessionId)) throw new Error(`сессия ${String(number)} завершилась`);
      if (meta.state === 'asking') throw new Error(`сессия ${String(number)} ждёт человека (${meta.reason ?? 'вопрос'})`);
      if (meta.state === 'starting') throw new Error(`сессия ${String(number)} ещё запускается`);
    };
    check();
    if (!meta) throw new Error(`сессия ${String(number)} завершилась`);
    let open: boolean;
    if (meta.ask) {
      open = await this.open(meta);
      check();
    } else open = meta.state === 'waiting' && Date.now() - meta.lastEventAt >= this.quietMs;
    // Без связи поставщик ввод не принимает. Сессии, которой сообщение ушло бы сразу, отказ называет причину (`put` в ai-cyborg); занятой оно, как и там, встаёт в очередь.
    const due = (meta.state === 'waiting' || (meta.state === 'working' && meta.background)) && Date.now() - meta.lastEventAt >= this.quietMs;
    const remote = this.remotes.get(meta.sessionId);
    if (!open && due && remote && meta.outbox.length === 0 && !meta.delivering && (await this.deps.offline?.(remote.sid))) {
      check();
      throw new Error(`сессия ${String(number)} без связи с хостом`);
    }
    check();
    if (!open || meta.outbox.length > 0 || meta.delivering) {
      meta.outbox.push(text);
      this.schedule(meta);
      return 'queued';
    }
    const working = meta.state === 'working' && !meta.background;
    const result = await this.deliver(meta, text);
    return result === 'sent' && working ? 'sent-working' : result;
  }

  /** Перед каждой записью правило проверяется заново: открытый запрос разрешения принял бы Enter за «Да». false - сейчас писать нельзя. */
  private async put(meta: Meta, data: string): Promise<boolean> {
    const alive = () => {
      const handle = this.metas.get(meta.sessionId) === meta && meta.state !== 'exited' ? this.deps.registry.live(meta.sessionId)?.handle : undefined;
      if (!handle) throw new Error(`сессия ${String(meta.number)} завершилась`);
      return handle;
    };
    alive();
    // Без признака поставщика ответ и запись идут в одном шаге цикла: событие между ними не вклинится.
    const open = this.open(meta);
    if (!(typeof open === 'boolean' ? open : await open)) return false;
    const handle = alive();
    try {
      await handle.write(data);
    } catch {
      throw new Error(`сессия ${String(meta.number)} завершилась`);
    }
    return true;
  }

  private async deliver(meta: Meta, text: string): Promise<'sent' | 'queued'> {
    meta.delivering = true;
    const signals = meta.signals;
    let refused = false;
    try {
      // Вставкой: перевод строки в тексте TUI мог бы принять за Enter и отправить сообщение по кускам.
      // Чистка у записи: в очередь попадает и текст итога, минуя validateSend.
      if (!(await this.put(meta, `\x1b[200~${cleanMessage(text)}\x1b[201~`))) {
        refused = true;
        meta.outbox.unshift(text);
        return 'queued';
      }
      await new Promise((resolve) => setTimeout(resolve, SUBMIT_DELAY_MS));
      if (await this.put(meta, '\r')) return 'sent';
      // Удалённой Enter не откладывают: что она делает, известно с задержкой, и позже он мог бы попасть в её диалог.
      if (!meta.ask || this.remotes.has(meta.sessionId)) throw new Error(`сессия ${String(meta.number)} начала ход: текст вставлен в её ввод, Enter не отправлен`);
      refused = true;
      meta.submitPending = true;
      return 'queued';
    } finally {
      if (!meta.submitPending) meta.delivering = false;
      // Хук UserPromptSubmit приходит позже Enter: тишина отсчитывается заново.
      meta.lastEventAt = Date.now();
      // Повод, пришедший во время отказа, не теряется; без него повторять нечего.
      if (this.metas.get(meta.sessionId) === meta && (!meta.ask || !refused || meta.signals !== signals)) this.schedule(meta);
    }
  }

  /** Отложенный Enter к уже вставленному тексту. */
  private async submit(meta: Meta): Promise<void> {
    if (!meta.submitPending || meta.submitting) return;
    meta.submitting = true;
    const signals = meta.signals;
    try {
      if (!(await this.put(meta, '\r'))) {
        meta.submitting = false;
        if (meta.signals !== signals) this.schedule(meta);
        return;
      }
    } catch {
      // Сессия завершилась: отправлять некуда.
    } finally {
      meta.submitting = false;
    }
    meta.submitPending = false;
    meta.delivering = false;
    meta.lastEventAt = Date.now();
    if (this.metas.get(meta.sessionId) === meta) this.schedule(meta);
  }

  /** Сообщение в очередь сессии без отказа: уйдёт, когда она будет ждать. false - сессии нет. */
  enqueue(sessionId: string, text: string): boolean {
    const meta = this.metas.get(sessionId);
    if (!meta || !this.deps.registry.live(sessionId)) return false;
    meta.outbox.push(text);
    this.schedule(meta);
    return true;
  }

  /**
   * Итог локальной дочерней (report_done): один за круг работы, в очередь открывшей сессии;
   * её уже нет - уведомлением рабочего стола.
   */
  reportLocal(number: number, report: ReportArgs, accepted = false): string {
    const meta = this.byNumber(number);
    const remote = meta === undefined ? undefined : this.remotes.get(meta.sessionId);
    // У удалённой сессии итог есть и без открывшей: тогда он показывается человеку уведомлением, как в ai-cyborg.
    if (!meta || (meta.lineage.parent === undefined && remote === undefined)) throw new Error('report_done есть только у сессии, открытой другой сессией');
    // Удалённой круг считает демон на хосте (он переживает перезапуск Cyborg): принятый им итог доставляется, даже если начало нового круга здесь ещё не прочитано.
    if (meta.reported && !accepted) throw new Error(REPORTED_ERROR);
    meta.reported = true;
    const text = reportText(number, remote?.host, report);
    if (meta.lineage.parent === undefined || !this.enqueue(meta.lineage.parent, text)) this.deps.notify(remote ? `CC${String(number)} · ${remote.host}` : `CC${String(number)}`, reportNote(report), meta.sessionId);
    return REPORT_ACCEPTED;
  }

  /** Закрыть вкладку по номеру, как крестик. */
  async close(number: number): Promise<void> {
    const id = this.sessionOf(number);
    const tab = id === undefined ? undefined : this.deps.registry.get(id);
    if (!tab) throw new Error(`сессии ${String(number)} нет`);
    this.deps.announce({ type: 'session:close', sessionId: tab.sessionId, number });
    await this.deps.closeTab(tab);
  }

  /** Сессии, которым ещё идёт очередь: для остановки в `deactivate`. */
  private disposed = false;

  dispose(): void {
    this.disposed = true;
    for (const meta of this.metas.values()) this.stop(meta);
  }
}
