import type { Disposable, UiContext } from '@cyborg-harness/contracts';
import type { ReadReply, TabInfo, ViewMessage } from '../../protocol.ts';
import { isMarkdown } from '../../md-links.ts';
import { cy, el } from './dom.ts';
import { imageLoader } from './images.ts';
import { MarkdownPane } from './md-pane.ts';
import { isDark, RUN_LABEL, type CodeFactory, type CodeView, type MarkdownKit } from './ports.ts';

// Вид «Просмотр»: вкладки файлов, каждая - Monaco только на чтение; изменённый против HEAD файл показан сравнением в одной колонке. Данные у главной части (`viewer.read`, `viewer.head`):
// вид только рисует. Файлы Markdown (фича 16) ведёт `MarkdownPane`: документ, сравнение, правка по кнопке, вопросы при конфликте с диском и при закрытии вкладки. Содержимое перечитывается при каждом показе вкладки (`FileViewer.load` ai-cyborg), переход к строке ждёт, пока в редакторе появится содержимое.

/** Сколько раз повторять отказ `viewer.unsaved` (паузы 50 мс, 100 мс, ... - около шести секунд). */
const UNSAVED_RETRIES = 7;
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

interface Pane {
  readonly doc: string;
  path: string;
  readonly body: HTMLElement;
  /** Файл на хосте удалённой сессии: только чтение. */
  readonly remote: boolean;
  code: CodeView | undefined;
  /** Вкладка Markdown (без `MarkdownKit` у вида или у не-Markdown - нет). */
  md: MarkdownPane | undefined;
  /** Номер чтения: ответ устаревшего чтения отбрасывается. */
  ticket: number;
  /** Окончание последнего чтения. */
  loading: Promise<void>;
  /** Строка, к которой перейти после чтения. */
  line: number | undefined;
}

/** `ready` ждётся перед созданием любого редактора: настоящий Monaco грузится по требованию, подставным в тестах ждать нечего. */
export function mountViewer(root: HTMLElement, ctx: UiContext, make: CodeFactory, markdown?: MarkdownKit, ready: () => Promise<void> = () => Promise.resolve()): Disposable {
  const sheet = el('link', { rel: 'stylesheet', href: new URL('./view.css', import.meta.url).href });
  const tabsBar = cy('cy-tabs', { id: 'tabs' }) as HTMLElement & { tabs: unknown; selected: string | undefined };
  tabsBar.setAttribute('label', 'Открытые файлы');
  const close = cy('cy-button', { id: 'close', textContent: 'Закрыть' });
  close.title = 'Закрыть вкладку';
  const bar = el('div', { id: 'bar' });
  bar.append(tabsBar, close);
  const where = el('span', { id: 'path' });
  const actions = el('span', { id: 'actions', className: 'file-actions' });
  const system = cy('cy-button', { id: 'open-system', textContent: 'Открыть в системе' });
  system.title = 'Открыть файл программой по умолчанию';
  // «▶ Запустить в терминале» (FR-18001): стоит перед «Открыть в системе» и показана, только если главная часть назвала файл запускаемым.
  const runButton = cy('cy-button', { id: 'run', textContent: RUN_LABEL });
  runButton.title = 'Запустить файл в системном терминале';
  runButton.hidden = true;
  // Кнопки правки Markdown стоят первыми: у файла Markdown они главные, у остальных места не занимают.
  const mdSlot = el('span', { id: 'md-actions', className: 'file-actions' });
  actions.append(runButton, system);
  const head = el('div', { id: 'head' });
  head.append(where, mdSlot, actions);
  const empty = el('p', { id: 'empty', textContent: 'Файл не открыт: выберите его в дереве или найдите поиском.' });
  const error = el('p', { id: 'error' });
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const bodies = el('div', { id: 'bodies' });
  root.className = 'viewer';
  root.append(sheet, bar, head, error, empty, bodies);

  const panes = new Map<string, Pane>();
  let active: string | undefined;
  let disposed = false;
  let dark = isDark(ctx.theme.tokens);
  const fontFamily = ctx.theme.tokens['--cy-font-mono'];

  const fail = (e: unknown): void => {
    error.textContent = messageOf(e);
    error.hidden = false;
  };
  const clearFail = (): void => void (error.hidden = true);
  const run = <T>(command: string, ...args: unknown[]): Promise<T> => ctx.commands.run(command, ...args) as Promise<T>;
  const images = imageLoader(run);

  /** Кнопка запуска у активной вкладки: только по ответу главной части; отказ команды кнопку не показывает. Ответ на прежнюю вкладку отбрасывается. */
  let runTicket = 0;
  function showRun(pane: Pane | undefined): void {
    const ticket = ++runTicket;
    runButton.hidden = true;
    if (!pane) return;
    run<boolean>('viewer.runnable', pane.path).then(
      (ok) => {
        if (ticket === runTicket && !disposed && active === pane.doc) runButton.hidden = ok !== true;
      },
      () => undefined,
    );
  }

  function render(): void {
    const list = [...panes.values()];
    tabsBar.tabs = list.map((p) => ({ id: p.doc, label: p.path.slice(p.path.lastIndexOf('/') + 1) + (p.md?.dirty ? ' ●' : '') }));
    tabsBar.selected = active;
    empty.hidden = list.length > 0;
    bar.hidden = list.length === 0;
    head.hidden = active === undefined;
    const current = active === undefined ? undefined : panes.get(active);
    where.textContent = current?.path ?? '';
    where.title = current?.path ?? '';
    system.hidden = current?.remote === true;
    mdSlot.replaceChildren(...(current?.md ? [current.md.actions] : []));
    for (const p of list) p.body.hidden = p.doc !== active;
  }

  /** Сколько файлов с несохранённой правкой (канал `edits:unsaved`): число уходит главной части при каждой перемене. */
  let reported = -1;
  /** Вкладки, закрытые не видом: правка ждёт ответа человека и до него считается несохранённой. */
  const limbo = new Set<MarkdownPane>();
  function reportUnsaved(): void {
    const count = [...panes.values()].filter((p) => p.md?.dirty).length + [...limbo].filter((m) => m.dirty).length;
    if (count === reported) return;
    reported = count;
    sendUnsaved(count, 0);
  }
  /** Главная часть может быть не активна (поднимается после перезапуска): отказ повторяем с нарастающей паузой, пока число то же. */
  function sendUnsaved(count: number, attempt: number): void {
    run('viewer.unsaved', count).catch(() => {
      if (attempt >= UNSAVED_RETRIES) return;
      setTimeout(() => {
        if (!disposed && reported === count) sendUnsaved(count, attempt + 1);
      }, 50 * 2 ** attempt);
    });
  }
  const onDirty = (): void => {
    if (disposed) return;
    render();
    reportUnsaved();
  };

  function openLink(link: { kind: 'web'; url: string } | { kind: 'file'; path: string; line?: number }): void {
    if (link.kind === 'web') void run('viewer.open-url', link.url).catch(fail);
    else void run('viewer.open', { path: link.path, ...(link.line !== undefined && { line: link.line }) }).catch(fail);
  }

  function markdownPane(path: string, body: HTMLElement): MarkdownPane | undefined {
    if (!markdown || !isMarkdown(path)) return undefined;
    return new MarkdownPane({
      path,
      body,
      kit: markdown,
      code: make,
      codeOptions: () => ({ dark, fontFamily, onLink: (url) => void run('viewer.open-url', url).catch(fail) }),
      ready,
      run,
      ask: (spec) => ctx.dialogs.show(spec),
      open: openLink,
      image: images.load,
      dirtyChanged: onDirty,
      fail,
      saveKey: 'Ctrl/Cmd+S',
      dark: () => dark,
      fontFamily,
    });
  }

  async function load(pane: Pane): Promise<void> {
    if (pane.md) {
      await pane.md.load();
      if (pane.line !== undefined) {
        const line = pane.line;
        pane.line = undefined;
        await pane.md.reveal(line);
      }
      return;
    }
    const ticket = ++pane.ticket;
    const [read, original] = await Promise.all([run<ReadReply>('viewer.read', pane.path), run<string | null>('viewer.head', pane.path).catch(() => null), ready()]);
    if (disposed || ticket !== pane.ticket || !panes.has(pane.doc)) return;
    if (read.content === undefined) {
      pane.code?.dispose();
      pane.code = undefined;
      pane.line = undefined;
      pane.body.replaceChildren(el('div', { className: 'file-error', textContent: read.error ?? 'Файл не прочитан' }));
      return;
    }
    if (!pane.code) {
      pane.body.replaceChildren();
      pane.code = make(pane.body, {
        path: pane.path,
        dark,
        fontFamily,
        onLink: (url) => void run('viewer.open-url', url).catch(fail),
      });
    }
    pane.code.show(read.content, original);
    if (pane.line !== undefined) {
      pane.code.reveal(pane.line);
      pane.line = undefined;
    }
  }

  /** Перечитать файл вкладки; ошибка чтения показана на самой вкладке, остальное - строкой ошибки вида. */
  function reload(pane: Pane): void {
    pane.loading = load(pane).catch((e: unknown) => fail(e));
  }

  function activate(doc: string | undefined, force: boolean): void {
    const changed = doc !== active;
    active = doc;
    render();
    const pane = doc === undefined ? undefined : panes.get(doc);
    if (pane && (changed || force)) reload(pane);
    if (changed || force) showRun(pane);
  }

  async function sync(focus?: string): Promise<void> {
    const tabs = await run<TabInfo[]>('viewer.tabs');
    if (disposed) return;
    const seen = new Set<string>();
    for (const tab of tabs) {
      seen.add(tab.doc);
      let pane = panes.get(tab.doc);
      if (!pane) {
        const body = el('div', { className: 'pane' });
        const remote = tab.remote === true;
        // Markdown удалённой вкладки - обычный просмотр текста, как в ai-cyborg: у документа есть «Править», а клон на хосте только для чтения.
        pane = { doc: tab.doc, path: tab.path, body, remote, code: undefined, md: remote ? undefined : markdownPane(tab.path, body), ticket: 0, loading: Promise.resolve(), line: undefined };
        panes.set(tab.doc, pane);
        bodies.append(body);
      }
      pane.path = tab.path;
      // Строка ждёт чтения вкладки: `load` перейдёт к ней один раз, когда в редакторе появится содержимое.
      if (tab.line !== undefined) pane.line = tab.line;
    }
    for (const [doc, pane] of panes) {
      if (seen.has(doc)) continue;
      pane.ticket++;
      pane.code?.dispose();
      pane.body.remove();
      panes.delete(doc);
      // Вкладку закрыл не вид: правка не теряется молча, вопрос задаётся и после закрытия.
      if (pane.md) {
        const md = pane.md;
        limbo.add(md);
        void md.closedElsewhere().catch(fail).finally(() => {
          limbo.delete(md);
          reportUnsaved();
        });
      }
    }
    reportUnsaved();
    const order = [...panes.keys()];
    const next = focus !== undefined && panes.has(focus) ? focus : active !== undefined && panes.has(active) ? active : order[order.length - 1];
    activate(next, focus !== undefined && focus === active);
  }

  let chain: Promise<unknown> = Promise.resolve();
  const queued = (focus?: string): void => {
    chain = chain.then(() => sync(focus)).catch(fail);
  };

  tabsBar.addEventListener('cy-select', (event) => {
    clearFail();
    const id = (event as CustomEvent<{ id: string }>).detail.id;
    if (panes.has(id)) activate(id, false);
  });
  close.addEventListener('click', () => {
    const pane = active === undefined ? undefined : panes.get(active);
    if (!pane) return;
    // Несохранённую правку Markdown не теряют молча: вопрос до закрытия вкладки.
    void (pane.md ? pane.md.confirmClose() : Promise.resolve(true))
      .then((go) => (go ? run('viewer.close-tab', pane.doc) : undefined))
      .catch(fail);
  });
  runButton.addEventListener('click', () => {
    const pane = active === undefined ? undefined : panes.get(active);
    // Предупреждение и окно «Файл не запущен» показывает главная часть; виду нужен только путь.
    if (pane) void run('viewer.run', pane.path).catch(fail);
  });
  system.addEventListener('click', () => {
    const pane = active === undefined ? undefined : panes.get(active);
    if (pane) void run('viewer.open-system', pane.path).catch(fail);
  });

  const subs: Disposable[] = [
    ctx.channel.onMessage((message) => {
      const m = message as ViewMessage;
      if (images.accept(m)) return;
      // Плагин поднят заново и числа не знает: повторяем своё.
      if (m.type === 'resync') {
        reported = -1;
        reportUnsaved();
      } else if (m.type === 'reveal') queued(m.doc);
      else if (m.type === 'tabs') queued();
    }),
    ctx.theme.onChange((tokens) => {
      dark = isDark(tokens);
      for (const p of panes.values()) {
        p.code?.setDark(dark);
        p.md?.setDark(dark);
      }
    }),
    // Вкладка не отмонтируется при сворачивании: файл мог измениться, пока вид был скрыт.
    ctx.onVisibilityChange((visible) => {
      const pane = visible && active !== undefined ? panes.get(active) : undefined;
      if (pane) reload(pane);
    }),
  ];
  render();
  reportUnsaved();
  queued();
  return {
    dispose() {
      disposed = true;
      images.dispose();
      for (const s of subs) s.dispose();
      for (const p of panes.values()) {
        p.code?.dispose();
        p.md?.dispose();
      }
      panes.clear();
    },
  };
}
