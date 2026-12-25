import { commandBars } from './command-bar.ts';
import type { Disposable, UiContext, UiTerminal } from '@cyborg-harness/contracts';
import { cy, el } from './dom.ts';
import { returnTarget, staleTitle, tabTooltip, type TabInfo } from '../tab-info.ts';
import { acceptsDrop, dropIntoSession, TREE_PATH_MIME } from './drop-path.ts';
import { DEFAULT_FONT_SIZE, stepFontSize, WheelStepper, parseFontSize } from './font-size.ts';
import { neighborAfterClose } from './neighbor.ts';
import { OutputGate } from './output-gate.ts';
import { moveItem } from './reorder.ts';
import { AppSelection, ShiftTap } from './shift-tap.ts';
import { SideDialog } from './side-dialog.ts';
import type { SideAnswer } from '../side-question.ts';
import { remoteTab } from './remote-paste.ts';
import { NO_OFFER, type Offer } from './suggested.ts';
import { bindTabDrag, bindTablist, markTab, selectTab, TAB_DRAG_MIME } from './tabs.ts';
import type { TermFacade, TermFactory } from './term-facade.ts';
import { DecModes } from './term-modes.ts';
import { applyOrder, ViewMemory } from './view-memory.ts';

// Вид «Сессии»: полоса вкладок и терминалы. Вкладки, состояние и метки - у главной части (`sessions.tabs`), вид ничего не хранит, кроме памяти вида
// (размер шрифта, порядок вкладок, режимы терминала) и перечитывает вкладки по толчку канала. Вывод идёт из ядра прямо в терминал по билету `pty.share()`,
// мимо хоста плагина; ввод и размер вид отправляет в тот же терминал. Диалоги - слой ядра (вместо alert и confirm окна ai-cyborg). Под терминалом - полоса кнопок (command-bar.ts) вместе с кнопками модели (suggested.ts).

const SESSION_COLORS = ['#d97757', '#3b82f6', '#10b981', '#a855f7', '#f59e0b', '#ec4899', '#14b8a6', '#6366f1'];
/** Цвет вкладки по документу: тот же у одной вкладки в любом запуске, у соседних разный. */
export function sessionColor(doc: string): string {
  let hash = 0;
  for (const ch of doc) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return SESSION_COLORS[hash % SESSION_COLORS.length] ?? '#d97757';
}

const STATE_LABEL: Readonly<Record<TabInfo['state'], string>> = { starting: 'идёт', working: 'работает', waiting: 'ждёт', exited: 'вышла' };
const MODES_SAVE_MS = 1000;
const encoder = new TextEncoder();
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Подписи репозиториев для меню: имя каталога; у совпавших имён - два последних сегмента; не длиннее 80 знаков (предел пункта меню ядра).
 * Полный путь в меню не помещается и человеку не нужен: репозитории проекта он узнаёт по имени.
 */
export function repoLabels(repos: readonly string[]): string[] {
  const names = repos.map((r) => r.replace(/\/+$/, '').split('/').pop() || r);
  return repos.map((repo, i) => {
    const name = names[i] ?? repo;
    const label = names.filter((n) => n === name).length > 1 ? repo.replace(/\/+$/, '').split('/').slice(-2).join('/') : name;
    return label.length > 80 ? `…${label.slice(-79)}` : label;
  });
}

export interface ViewDeps {
  readonly makeTerm: TermFactory;
  /** Окно в фокусе: без фокуса вывод копится и уходит пачкой (output-gate.ts). По умолчанию `document.hasFocus`. */
  readonly focused?: () => boolean;
  /** Клавиша команд нажата с колесом: Cmd на macOS, Ctrl вне него. По умолчанию по `navigator.platform`. */
  readonly commandKey?: (event: { ctrlKey: boolean; metaKey: boolean }) => boolean;
  /** Ответ модели в окне вопроса: окно рисует Markdown (side-markdown.ts), без него - текст как есть. */
  readonly renderAnswer?: (target: HTMLElement, text: string, link: (href: string) => void) => void;
}

/** Всё, что вид держит про одну вкладку. */
interface Pane {
  readonly doc: string;
  info: TabInfo;
  /** Кнопка «К #N в списке». */
  back: HTMLElement;
  /** Кнопка «↻»: окружение сессии устарело. */
  readonly restart: HTMLElement;
  readonly tab: HTMLElement;
  readonly label: HTMLElement;
  readonly body: HTMLElement;
  readonly host: HTMLElement;
  readonly notice: HTMLElement;
  term: TermFacade | undefined;
  uiTerm: UiTerminal | undefined;
  /** Сессия, к чьему терминалу вид подключён. */
  attached: string | null;
  attaching: boolean;
  /** Накопленный вывод в размере pty хоста ещё разбирается: подгонка под окно ждёт. */
  replaying: boolean;
  modes: DecModes;
  modesTimer: ReturnType<typeof setTimeout> | undefined;
  subscriptions: Disposable[];
  exitCode: number | undefined;
  /** Отдельное нажатие Shift и выделение, которое ведёт сама программа. */
  readonly tap: ShiftTap;
  readonly appSelection: AppSelection;
  side: SideDialog | undefined;
}

export function mountSessions(root: HTMLElement, ctx: UiContext, deps: ViewDeps): Disposable {
  const memory = new ViewMemory(ctx.state);
  const run = (command: string, ...args: unknown[]): Promise<unknown> => ctx.commands.run(command, ...args);
  const commandKey = deps.commandKey ?? ((event) => (/Mac/i.test(navigator.platform) ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey));
  const panes = new Map<string, Pane>();
  /** Вкладки, чей перезапуск идёт: «Восстановить» им не предлагается, иначе процессов стало бы два. */
  const restarting = new Set<string>();
  // Кнопки модели по сессиям: толчок канала может прийти раньше, чем появится вкладка.
  const offers = new Map<string, Offer>();
  let order: string[] = [];
  let active: string | null = null;
  /** Выбранный проект (FR-10011): `undefined` - плагина проектов нет и показано всё, `null` - проект не выбран. */
  let project: string | null | undefined;
  let synced = false;
  /** Последняя выбранная вкладка каждого проекта: на неё возвращает смена проекта. */
  const lastOf = new Map<string, string>();
  let fontSize = memory.fontSize;
  let disposed = false;

  // ---------- разметка ----------
  const strip = el('nav', { id: 'strip' });
  bindTablist(strip, 'Сессии');
  const create = cy('cy-button', { id: 'new', textContent: '+ Новая сессия', title: 'Новая сессия (Ctrl+Shift+N, на macOS Cmd+Shift+N)' });
  const bar = el('header', { id: 'bar' });
  bar.append(strip, create);
  const stage = el('div', { id: 'stage' });
  const empty = cy('cy-empty', { id: 'empty', textContent: 'Выберите проект и откройте сессию кнопкой «Новая сессия»' });
  empty.setAttribute('heading', 'Нет сессий');
  stage.append(empty);
  const sheet = (href: string) => el('link', { rel: 'stylesheet', href: new URL(href, import.meta.url).href });
  root.append(sheet('./xterm.css'), sheet('./ui.css'), bar, stage);

  // ---------- диалоги слоя ядра ----------
  const ask = (title: string, message: string, confirm?: string): Promise<boolean> =>
    ctx.dialogs
      .show({ kind: 'ask', title, message, buttons: confirm ? [{ id: 'yes', label: confirm }, { id: 'no', label: 'Отмена' }] : [{ id: 'ok', label: 'Закрыть' }] })
      .then((answer) => answer === 'yes' || answer === 'ok');
  const fail = (title: string, error: unknown): void => void ask(title, messageOf(error)).catch(() => undefined);

  // ---------- вывод: окно без фокуса отдаёт его пачкой ----------
  const gate = new OutputGate<Pane>({
    focused: deps.focused ?? (() => document.hasFocus()),
    write: (pane, data) => pane.term?.write(data),
    setTimer: (fn, ms) => void setTimeout(fn, ms),
  });

  /** Подгонка под узел, кроме вкладки, чей накопленный вывод ещё разбирается: иначе он лёг бы уже в новой ширине. */
  const fit = (pane: Pane | undefined): void => void (pane && !pane.replaying && pane.term?.fit());

  // ---------- полоса кнопок ----------
  const bars = commandBars(
    run,
    () => {
      const pane = active === null ? undefined : panes.get(active);
      const sessionId = pane?.info.sessionId;
      if (!pane || !sessionId) return undefined;
      return {
        body: pane.body,
        sessionId,
        exited: pane.info.state === 'exited' || pane.exitCode !== undefined,
        model: {
          offer: () => offers.get(sessionId) ?? NO_OFFER,
          exited: () => pane.info.state === 'exited' || !pane.uiTerm,
          write: (data) => pane.uiTerm?.write(data) ?? Promise.reject(new Error('терминал сессии не открыт')),
        },
        fit: () => fit(pane),
        focus: () => pane.term?.focus(),
      };
    },
    () => ctx.visible,
    (items, at) => ctx.dialogs.show({ kind: 'menu', items: items.map((i) => ({ id: i.id, label: i.label })), at }),
  );

  // ---------- вкладки ----------
  /** Вкладки выбранного проекта в порядке полосы; остальные скрыты, их терминалы живут дальше. */
  const inProject = (pane: Pane): boolean => project === undefined || pane.info.project === undefined || pane.info.project === project;
  const shown = (): string[] => order.filter((doc) => {
    const pane = panes.get(doc);
    return pane !== undefined && inProject(pane);
  });

  const hide = (pane: Pane): void => {
    pane.body.hidden = pane.doc !== active;
  };

  function select(doc: string | null): void {
    active = doc !== null && panes.has(doc) ? doc : null;
    // Выбор вкладки - `cyborg.sessions.active` для дерева и поиска.
    void run('sessions.active', ...(active === null ? [] : [active])).catch(() => undefined);
    for (const pane of panes.values()) {
      pane.tab.hidden = !inProject(pane);
      selectTab(pane.tab, pane.doc === active);
      hide(pane);
    }
    empty.hidden = shown().length > 0;
    const pane = active === null ? undefined : panes.get(active);
    if (pane?.info.project !== undefined) lastOf.set(pane.info.project, pane.doc);
    // FR-10009: вкладка выбранной сессии прокручивается в видимую часть полосы минимальным сдвигом.
    pane?.tab.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    if (pane?.term) {
      fit(pane);
      pane.term.focus();
    }
    bars.refresh();
  }

  function describeTab(pane: Pane): void {
    const { info } = pane;
    pane.label.textContent = info.title;
    const stale = info.env && staleTitle(info.env);
    pane.tab.title = tabTooltip(info);
    pane.tab.classList.toggle('env-stale', info.env !== undefined);
    pane.tab.classList.toggle('env-locked', info.env?.restart === false);
    pane.restart.hidden = !info.env?.restart;
    pane.restart.title = stale ?? '';
    pane.tab.setAttribute('data-state', info.state);
    pane.tab.setAttribute('aria-label', `${info.title}, ${info.previous ? 'прошлый запуск' : STATE_LABEL[info.state]}${info.reason ? `: ${info.reason}` : ''}${stale ? `. ${stale}` : ''}`);
    const back = returnTarget(info.labels);
    if (back) pane.tab.setAttribute('data-return', back.label);
    else pane.tab.removeAttribute('data-return');
    // Возврат к строке списка (FR-1031): кнопка есть, только пока отвечает trackers.
    pane.back.hidden = !(back && info.returnable);
    pane.back.textContent = back?.label ?? '';
    pane.back.title = back?.title ?? '';
  }

  function makePane(info: TabInfo): Pane {
    const tab = markTab(el('div', { className: 'tab' }));
    tab.draggable = true;
    tab.style.setProperty('--session', sessionColor(info.doc));
    const dot = el('span', { className: 'dot' });
    const label = el('span', { className: 'label' });
    const close = el('span', { className: 'close', textContent: '×', title: 'Закрыть вкладку' });
    close.setAttribute('role', 'button');
    close.setAttribute('aria-label', 'Закрыть вкладку');
    const back = el('button', { className: 'return' });
    back.hidden = true;
    const restart = el('button', { className: 'env-restart', textContent: '↻' });
    restart.setAttribute('aria-label', 'Перезапустить сессию с новым окружением');
    restart.hidden = true;
    tab.append(dot, label, back, restart, close);
    const body = el('div', { className: 'pane' });
    const host = el('div', { className: 'term-host' });
    const notice = el('div', { className: 'notice' });
    notice.hidden = true;
    body.append(host, notice);
    body.style.setProperty('--session', sessionColor(info.doc));
    stage.append(body);
    const pane: Pane = { doc: info.doc, info, tab, label, back, restart, body, host, notice, term: undefined, uiTerm: undefined, attached: null, attaching: false, replaying: false, modes: new DecModes(), modesTimer: undefined, subscriptions: [], exitCode: undefined, tap: new ShiftTap(), appSelection: new AppSelection(), side: undefined };
    bindSideQuestion(pane);
    tab.addEventListener('click', () => select(pane.doc));
    back.addEventListener('click', (event) => {
      event.stopPropagation();
      void run('sessions.return', pane.doc).catch((error: unknown) => fail('Не удалось открыть список', error));
    });
    restart.addEventListener('click', (event) => {
      event.stopPropagation();
      void restartSession(pane);
    });
    close.addEventListener('click', (event) => {
      (event as Event).stopPropagation();
      void closeTab(pane);
    });
    bindPathDrop(host, pane);
    bindPathDrop(tab, pane);
    describeTab(pane);
    return pane;
  }

  // ---------- бросок пути ----------
  const exited = (pane: Pane): boolean => pane.info.state === 'exited' || pane.exitCode !== undefined;

  /**
   * Бросок пути на терминал или на вкладку сессии (FR-3002): путь строки дерева отдаёт ядро (`ctx.drag.drop`), путь файла ОС - `ctx.drag.pathForFile`
   * (FR-3004, ядро rc.16); в терминал они идут в кавычках оболочки (FR-3003), вне этих зон ничего не происходит (FR-3005). Перетаскивание без файла и пути
   * дерева (текст, вкладка) зона не перехватывает; над завершённой сессией курсор «нельзя».
   */
  function bindPathDrop(zone: HTMLElement, pane: Pane): void {
    zone.addEventListener('dragover', (event) => {
      const data = (event as DragEvent).dataTransfer;
      if (!data || !acceptsDrop(Array.from(data.types ?? []))) return;
      (event as Event).preventDefault();
      data.dropEffect = exited(pane) ? 'none' : 'copy';
    });
    zone.addEventListener('drop', (event) => {
      const data = (event as DragEvent).dataTransfer;
      if (data?.types && Array.from(data.types).includes(TAB_DRAG_MIME)) return;
      (event as Event).preventDefault();
      // `dataTransfer` после обработчика пуст, поэтому файлы берутся сразу. Перетаскивание из дерева ядро ведёт настоящим файлом, так что `files` есть и у него:
      // путь строки дерева главнее.
      const files = data?.files;
      const paths = typeof ctx.drag.pathForFile === 'function' ? Array.from(files ?? [], (file) => ctx.drag.pathForFile(file)) : [];
      void ctx.drag.drop().then((dropped) => {
        if (!pane.term) return;
        const tree = { types: [TREE_PATH_MIME], getData: () => dropped?.path ?? '', files: [] as unknown as FileList };
        const os = { types: ['Files'], getData: () => '', files: paths as unknown as FileList };
        dropIntoSession({ exited: exited(pane), term: pane.term }, dropped ? tree : os, (path) => path as unknown as string, () => select(pane.doc));
      }, () => undefined);
    });
  }

  // ---------- кнопки модели ----------
  /** Полоса есть только у активной вкладки: остальные перерисует выбор. */
  function receiveOffer(sessionId: string, offer: Offer): void {
    offers.set(sessionId, offer);
    bars.refresh();
  }

  /** Вид открылся позже кнопок (перезагрузка окна): спрашивает их; толчок, пришедший раньше ответа, новее. */
  async function askOffer(sessionId: string): Promise<void> {
    const offer = (await run('sessions.actions', sessionId).catch(() => undefined)) as Offer | undefined;
    if (offer && !offers.has(sessionId)) receiveOffer(sessionId, offer);
  }

  // ---------- вопрос по выделенному ----------
  const SIDE_NOT_COPIED = 'Claude Code не передал выделенное, а в буфере обмена прежний текст - его не отправляю. Выделите заново и нажмите Shift.';
  /** Выделение в терминале и отдельное нажатие Shift: окно с ответом форка сессии по этому фрагменту. Слушатели в capture - раньше xterm. */
  function bindSideQuestion(pane: Pane): void {
    const { host, tap, appSelection } = pane;
    const selected = (): string => pane.term?.selection() ?? '';
    const onKey = (event: Event): void => {
      const key = event as KeyboardEvent;
      const now = performance.now();
      if (key.type === 'keydown') appSelection.key(key.key);
      if (!tap.key(key, now, selected() !== '' || appSelection.live(now))) return;
      const own = selected() || appSelection.copiedText(now);
      // Программа выделяла сама и копию прислала мимо OSC 52: она в системном буфере.
      if (own) openSide(pane, own);
      else
        void run('sessions.paste-text').then(
          (text) => {
            if (typeof text !== 'string') return;
            if (appSelection.fresh(text)) return openSide(pane, text);
            // Тот же текст выделен повторно - буфер не сменился, но он и есть фрагмент открытой переписки.
            const dialog = sideDialog(pane);
            if (dialog && !dialog.resume(text)) dialog.notice(SIDE_NOT_COPIED);
          },
          () => undefined,
        );
    };
    host.addEventListener('keydown', onKey, true);
    host.addEventListener('keyup', onKey, true);
    host.addEventListener(
      'mousedown',
      (event) => {
        tap.pointer();
        const down = appSelection.pointerDown((event as MouseEvent).clientX, (event as MouseEvent).clientY);
        // Выделять сама программа может, только когда ведёт мышь; иначе выделяет xterm и буфер не нужен.
        if (!pane.term?.tracksMouse()) return;
        void run('sessions.paste-text').then(
          (text) => appSelection.baseline(down, typeof text === 'string' ? text : null),
          () => appSelection.baseline(down, null),
        );
      },
      true,
    );
    host.addEventListener('mouseup', (event) => appSelection.pointerUp((event as MouseEvent).clientX, (event as MouseEvent).clientY, performance.now(), selected() !== ''), true);
  }

  function openSide(pane: Pane, fragment: string): void {
    if (fragment.trim()) sideDialog(pane)?.start(fragment);
  }

  function sideDialog(pane: Pane): SideDialog | undefined {
    if (disposed || panes.get(pane.doc) !== pane) return undefined;
    return (pane.side ??= newSideDialog(pane));
  }

  function newSideDialog(pane: Pane): SideDialog {
    // Снимается вопрос той сессии, которой задан: сессия вкладки могла смениться.
    const asked = new Map<string, string>();
    return new SideDialog(pane.body, {
      ask: async (prompt, askId) => {
        const sessionId = pane.info.sessionId;
        if (sessionId === null) return { ok: false, reason: 'session-ended' };
        asked.set(askId, sessionId);
        return (await run('sessions.side-ask', sessionId, prompt, askId)) as SideAnswer;
      },
      cancel: (askId) => {
        const sessionId = asked.get(askId);
        if (sessionId !== undefined) void run('sessions.side-cancel', sessionId, askId).catch(() => undefined);
      },
      render: deps.renderAnswer,
      link: (href) => {
        const [command, target] = /^https?:/i.test(href) ? ['sessions.open-url', href] : ['sessions.open-path', href.startsWith('/') ? href : `${pane.info.cwd ?? ''}/${href}`];
        void run(command, target).catch((error: unknown) => fail('Не удалось открыть', error));
      },
      savedBox: () => memory.sideBox,
      saveBox: (box) => memory.setSideBox(box),
      focusTerminal: () => pane.term?.focus(),
    });
  }

  async function closeTab(pane: Pane): Promise<void> {
    if (pane.info.state !== 'exited' && !pane.info.previous && !(await ask('Сессия ещё работает', 'Завершить её и закрыть вкладку?', 'Завершить'))) return;
    const next = active === pane.doc ? neighborAfterClose(shown(), pane.doc) : active;
    try {
      await run('sessions.close-tab', pane.doc);
    } catch (error) {
      return fail('Не удалось закрыть вкладку', error);
    }
    await refresh();
    select(next ?? null);
  }

  async function restartSession(pane: Pane): Promise<void> {
    if (!(await ask('Окружение изменилось', 'Перезапустить сессию с новым окружением? Разговор продолжится, процесс Claude Code начнётся заново.', 'Перезапустить'))) return;
    restarting.add(pane.doc);
    try {
      await run('sessions.restart', pane.doc);
    } catch (error) {
      fail('Сессия не перезапущена', error);
    } finally {
      restarting.delete(pane.doc);
      await refresh();
    }
  }

  // ---------- терминал вкладки ----------
  function showNotice(pane: Pane): void {
    const { info } = pane;
    pane.notice.replaceChildren();
    const exited = info.state === 'exited' && !restarting.has(pane.doc);
    pane.notice.hidden = !exited;
    if (!exited) return;
    const text = el('span', { textContent: info.previous ? 'Сессия прошлого запуска' : `Сессия завершена${pane.exitCode !== undefined ? ` (код ${String(pane.exitCode)})` : ''}` });
    const restore = cy('cy-button', { textContent: 'Восстановить' });
    restore.setAttribute('variant', 'primary');
    restore.addEventListener('click', () => void run('sessions.restore', pane.doc).then(() => refresh(), (error: unknown) => fail('Сессия не восстановлена', error)));
    pane.notice.append(text, restore);
  }

  function saveModes(pane: Pane): void {
    clearTimeout(pane.modesTimer);
    pane.modesTimer = setTimeout(() => memory.setModes(pane.doc, pane.modes.restore()), MODES_SAVE_MS);
  }

  function detach(pane: Pane): void {
    for (const s of pane.subscriptions) s.dispose();
    pane.subscriptions = [];
    pane.uiTerm?.close();
    pane.uiTerm = undefined;
    gate.drop(pane);
  }

  /** Подключает терминал вкладки к идущей сессии по новому билету: так вид возвращается после перезагрузки окна и подхвата сессии. */
  async function attach(pane: Pane): Promise<void> {
    const sessionId = pane.info.sessionId;
    if (sessionId === null || pane.attaching || pane.attached === sessionId) return;
    pane.attaching = true;
    try {
      const opened = (await run('sessions.reopen', pane.doc)) as { sessionId: string; ticket: string; size?: { cols: number; rows: number } };
      const uiTerm = await ctx.terminal.open(opened.ticket);
      if (disposed) return uiTerm.close();
      detach(pane);
      pane.term?.dispose();
      pane.host.replaceChildren();
      pane.exitCode = undefined;
      const term = deps.makeTerm(
        {
          input: (data) => void uiTerm.write(data).catch(() => undefined),
          resize: (cols, rows) => void uiTerm.resize(cols, rows).catch(() => undefined),
          openPath: (path) => void run('sessions.open-path', path).catch((error: unknown) => fail('Не удалось открыть', error)),
          openUrl: (url) => void run('sessions.open-url', url).catch((error: unknown) => fail('Не удалось открыть ссылку', error)),
          copy: (text) => void run('sessions.copy', text).catch(() => undefined),
          pasteFromClipboard: () => void run('sessions.paste-text').then((text) => typeof text === 'string' && text && term.paste(text), () => undefined),
          programCopied: (text) => pane.appSelection.copied(text, performance.now()),
        },
        { fontSize, tokens: ctx.theme.tokens, remote: remoteTab(pane.info.agent) },
      );
      pane.term = term;
      pane.uiTerm = uiTerm;
      pane.attached = opened.sessionId;
      term.open(pane.host);
      // До вывода: экран, нарисованный под размер pty на хосте, в другом размере лёг бы неверно; скрытая вкладка подгоняется только при выборе.
      if (opened.size) term.resize(opened.size.cols, opened.size.rows);
      bars.refresh();
      void askOffer(opened.sessionId);
      // Режимы терминала, включённые до начала хвоста (Claude включает их один раз), возвращаются перед хвостом: иначе после перезагрузки окна вставка и мышь не работают.
      const modes = new DecModes();
      const saved = memory.modesOf(pane.doc);
      if (saved) modes.feed(encoder.encode(saved));
      pane.modes = modes;
      const fitPty = (): void => {
        term.fit();
        const { cols, rows } = term.size();
        void uiTerm.resize(cols, rows).catch(() => undefined);
      };
      // Терминал разбирает вывод не сразу: заданный хостом размер держится, пока накопленное не разобрано, потом вкладка подгоняется под окно.
      pane.replaying = opened.size !== undefined;
      term.write(
        modes.restore() + uiTerm.backlog,
        opened.size &&
          (() => {
            if (pane.term !== term) return;
            pane.replaying = false;
            if (pane.doc === active) fitPty();
          }),
      );
      modes.feed(encoder.encode(uiTerm.backlog));
      saveModes(pane);
      pane.subscriptions.push(
        uiTerm.onData((chunk) => {
          modes.feed(encoder.encode(chunk));
          if (chunk.includes('[?')) saveModes(pane);
          gate.push(pane, chunk);
        }),
        uiTerm.onExit((exit) => {
          gate.flush(pane);
          pane.exitCode = exit.code;
          void refresh();
        }),
      );
      if (pane.doc === active) {
        if (!pane.replaying) fitPty();
        term.focus();
      }
    } catch (error) {
      fail('Терминал сессии не открылся', error);
    } finally {
      pane.attaching = false;
    }
  }

  // ---------- перечитывание вкладок ----------
  let refreshing: Promise<void> | undefined;
  let again = false;
  function refresh(): Promise<void> {
    if (refreshing) {
      again = true;
      return refreshing;
    }
    refreshing = (async () => {
      do {
        again = false;
        await sync();
      } while (again && !disposed);
    })().finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  }

  async function selectedProject(): Promise<string | null | undefined> {
    try {
      const projects = await ctx.contracts.get('cyborg.projects', 1);
      return projects ? ((await projects.selected())?.id ?? null) : undefined;
    } catch {
      return undefined;
    }
  }

  async function sync(): Promise<void> {
    const current = await selectedProject();
    let tabs: TabInfo[];
    try {
      tabs = (await run('sessions.tabs')) as TabInfo[];
    } catch {
      return;
    }
    if (disposed) return;
    const docs = tabs.map((t) => t.doc);
    for (const [doc, pane] of panes) {
      if (docs.includes(doc)) continue;
      pane.side?.dispose();
      detach(pane);
      pane.term?.dispose();
      pane.tab.remove();
      pane.body.remove();
      if (pane.info.sessionId !== null) offers.delete(pane.info.sessionId);
      panes.delete(doc);
    }
    for (const info of tabs) {
      const known = panes.get(info.doc);
      if (known) {
        known.info = info;
        describeTab(known);
        if (known.attached !== null && known.attached !== info.sessionId) {
          // Сессия вкладки сменилась (восстановление): прежний терминал не нужен.
          detach(known);
          known.term?.dispose();
          known.term = undefined;
          known.attached = null;
          known.host.replaceChildren();
        }
      } else {
        const pane = makePane(info);
        panes.set(info.doc, pane);
      }
    }
    order = applyOrder(order.length ? order : memory.order, docs, (doc) => panes.get(doc)?.info.parent);
    strip.append(...order.map((doc) => panes.get(doc)?.tab).filter((t): t is HTMLElement => t !== undefined));
    memory.forget(docs);
    memory.setOrder(order);
    for (const pane of panes.values()) {
      showNotice(pane);
      void attach(pane);
    }
    // Первое чтение - не смена проекта: выбирается последняя вкладка, как и раньше.
    const switched = synced && current !== project;
    synced = true;
    project = current;
    const visible = shown();
    if (active !== null && visible.includes(active)) select(active);
    else {
      const last = switched && typeof project === 'string' ? lastOf.get(project) : undefined;
      select(last !== undefined && visible.includes(last) ? last : (visible[switched ? 0 : visible.length - 1] ?? null));
    }
  }

  bindTabDrag(strip, (from, to) => {
    const fromDoc = [...panes.values()].find((p) => p.tab === from)?.doc;
    const toDoc = [...panes.values()].find((p) => p.tab === to)?.doc;
    if (fromDoc === undefined || toDoc === undefined) return;
    order = moveItem(order, order.indexOf(fromDoc), order.indexOf(toDoc));
    strip.append(...order.map((doc) => panes.get(doc)?.tab).filter((t): t is HTMLElement => t !== undefined));
    memory.setOrder(order);
  });

  // ---------- новая сессия ----------
  async function newSession(): Promise<void> {
    try {
      const projects = await ctx.contracts.get('cyborg.projects', 1);
      const project = await projects?.selected();
      if (!project || project.repos.length === 0) return void (await ask('Нет проекта', 'Выберите проект с репозиторием: сессия стартует в репозитории проекта.'));
      let repo = project.repos[0];
      if (project.repos.length > 1) {
        const items = repoLabels(project.repos).map((label, i) => ({ id: String(i), label }));
        const answer = await ctx.dialogs.show({ kind: 'menu', items, at: { x: 16, y: 40 } });
        if (answer === undefined) return;
        repo = project.repos[Number(answer)];
      }
      if (repo === undefined) return;
      const opened = (await run('sessions.create', { cwd: repo, addDirs: project.repos.filter((r) => r !== repo) })) as { sessionId: string };
      await refresh();
      const doc = [...panes.values()].find((p) => p.info.sessionId === opened.sessionId)?.doc;
      select(doc ?? active);
    } catch (error) {
      // Сессия не стартовала: причина названа, а не потеряна в консоли.
      fail('Сессия не открылась', error);
    }
  }
  create.addEventListener('click', () => void newSession());

  // ---------- размер шрифта ----------
  /** Размер общий с соседними плагинами: главная часть хранит его и отдаёт контрактом `sessions.font-size`. */
  const reportFontSize = (size: number): void => void ctx.commands.run('sessions.font-size', size).catch(() => undefined);
  function setFontSize(size: number): void {
    if (size === fontSize) return;
    fontSize = size;
    memory.setFontSize(size);
    reportFontSize(size);
    for (const pane of panes.values()) pane.term?.setFontSize(size);
    if (active !== null) fit(panes.get(active));
  }
  // В capture до xterm: иначе колесо с клавишей команд прокрутит историю терминала.
  const wheelSteps = new WheelStepper();
  const onWheel = (event: Event): void => {
    const wheel = event as WheelEvent;
    if (!commandKey(wheel)) return;
    wheel.preventDefault();
    wheel.stopPropagation();
    setFontSize(stepFontSize(fontSize, wheelSteps.push(wheel.deltaY, wheel.timeStamp)));
  };
  root.addEventListener('wheel', onWheel, { capture: true, passive: false });

  // Размер экрана изменился - терминал и pty растут вместе с ним, иначе TUI займёт угол.
  const resized = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => active !== null && fit(panes.get(active)));
  resized?.observe(stage);

  const themed = ctx.theme.onChange((tokens) => {
    for (const pane of panes.values()) pane.term?.setTheme(tokens);
  });
  const pushed = ctx.channel.onMessage((message) => {
    const type = typeof message === 'object' && message !== null ? (message as { type?: unknown }).type : undefined;
    if (type === 'tabs') void refresh();
    else if (type === 'reveal') {
      const doc = (message as { doc?: unknown }).doc;
      void refresh().then(() => typeof doc === 'string' && select(doc));
    } else if (type === 'actions') {
      const { sessionId, actions, ready } = message as { sessionId?: unknown; actions?: unknown; ready?: unknown };
      if (typeof sessionId === 'string' && Array.isArray(actions)) receiveOffer(sessionId, { actions: actions as Offer['actions'], ready: ready === true });
    } else if (type === 'new-session') void newSession();
    else if (type === 'font-reset') setFontSize(DEFAULT_FONT_SIZE);
    else if (type === 'font') setFontSize(parseFontSize((message as { size?: unknown }).size));
    else if (type === 'bar') bars.refresh();
  });
  const remembered = fontSize;
  void ctx.commands.run('sessions.font-size').then(
    (saved) => {
      // Пока шёл ответ, человек мог уже крутить колесо: его размер главнее сохранённого.
      if (fontSize !== remembered) return;
      if (typeof saved === 'number') setFontSize(parseFontSize(saved));
      else reportFontSize(fontSize);
    },
    () => undefined,
  );
  const visible = ctx.onVisibilityChange((shown) => {
    if (shown && active !== null) fit(panes.get(active));
    bars.refresh();
  });

  void refresh();
  return {
    dispose: () => {
      disposed = true;
      pushed.dispose();
      themed.dispose();
      visible.dispose();
      bars.dispose();
      resized?.disconnect();
      root.removeEventListener('wheel', onWheel, { capture: true });
      for (const pane of panes.values()) {
        clearTimeout(pane.modesTimer);
        memory.setModes(pane.doc, pane.modes.restore());
        pane.side?.dispose();
        detach(pane);
        pane.term?.dispose();
      }
      panes.clear();
      root.replaceChildren();
    },
  };
}
