import type { Disposable, UiContext } from '@cyborg-harness/contracts';
import { lineSummary, moveActive, resultSummary } from '../model.ts';
import { queryProblem, type MatchRange, type SearchOptions } from '../pattern.ts';
import { MODES, type Choice, type FilesReply, type LinesReply, type LoadReply, type Mode, type OpenData, type ReopenMessage } from '../protocol.ts';
import { cy, el } from './dom.ts';

// Окно поиска (src/renderer/search-dialog.ts ai-cyborg): режим «Файлы», «Текст», «Изменения», поле запроса, переключатели регистра, слова и выражения, список результатов.
// Сам вид ничего не ищет: сравнение имён и git у главной части (`search.files`, `search.text`, `search.changes`), вид рисует ответ и отбрасывает устаревший (номер запроса).
// Режим и переключатели запоминаются в памяти вида (`ctx.state`, ключи `mode` и `regex`, `caseSensitive`, `wholeWord`: бывшие `cyborg.search.*` localStorage).

/** Запрос по содержимому и изменениям уходит, когда набор на мгновение остановился. */
export const TYPING_PAUSE_MS = 250;

const INFO: Record<Mode, { label: string; placeholder: string; list: string }> = {
  files: { label: 'Файлы', placeholder: 'Часть имени файла', list: 'Найденные файлы' },
  text: { label: 'Текст', placeholder: 'Текст в файлах', list: 'Найденные строки' },
  changes: { label: 'Изменения', placeholder: 'Текст в добавленных и удалённых строках', list: 'Найденные строки изменений' },
};

interface Remembered {
  mode?: Mode;
  regex?: boolean;
  caseSensitive?: boolean;
  wholeWord?: boolean;
}

/** Строка результата: поиск по имени даёт файл, по содержимому и изменениям - строку. */
interface Row {
  readonly path: string;
  readonly line?: number;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const isMode = (value: unknown): value is Mode => MODES.includes(value as Mode);

export function mount(root: HTMLElement, ctx: UiContext): Disposable {
  const data = ctx.modal?.data as OpenData | undefined;
  const ticket = data?.ticket ?? 0;
  const roots = data?.roots ?? [];
  const saved = (ctx.state.value ?? {}) as Remembered;
  const options: SearchOptions = { regex: saved.regex === true, caseSensitive: saved.caseSensitive === true, wholeWord: saved.wholeWord === true };
  let mode: Mode = isMode(data?.mode) ? data.mode : isMode(saved.mode) ? saved.mode : 'files';

  const sheet = el('link', { rel: 'stylesheet', href: new URL('./search.css', import.meta.url).href });
  const tabs = cy('cy-tabs', { id: 'modes', tabs: MODES.map((id) => ({ id, label: INFO[id].label })), selected: mode }) as HTMLElement & { selected: string };
  tabs.setAttribute('label', 'Вид поиска');
  // Своё поле, а не `cy-field`: его `input` в теневом дереве, а `combobox`, `aria-controls` на список и выделение набранного нужны самому полю.
  const input = el('input', { id: 'query', type: 'text', value: data?.query ?? '', autocomplete: 'off', spellcheck: false });
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-expanded', 'true');
  input.setAttribute('aria-controls', 'results');
  input.setAttribute('aria-autocomplete', 'list');
  const toggles = {
    caseSensitive: cy('cy-button', { id: 'case', textContent: 'Aa' }),
    wholeWord: cy('cy-button', { id: 'word', textContent: 'W' }),
    regex: cy('cy-button', { id: 'regex', textContent: '.*' }),
  };
  toggles.caseSensitive.title = 'Учитывать регистр';
  toggles.wholeWord.title = 'Целое слово';
  toggles.regex.title = 'Регулярное выражение';
  const bar = el('div', { id: 'bar' });
  bar.append(input, toggles.caseSensitive, toggles.wholeWord, toggles.regex);
  const status = el('p', { id: 'status' });
  status.setAttribute('role', 'status');
  const list = el('div', { id: 'results' });
  list.setAttribute('role', 'listbox');
  root.append(sheet, tabs, bar, status, list);

  let rows: Row[] = [];
  let active = 0;
  /** Номер запроса: ответ вытесненного запроса не рисуется. */
  let requested = 0;
  let loaded = false;
  let pause: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const remember = (): void => {
    try {
      void Promise.resolve(ctx.state.set({ mode, ...options } satisfies Remembered)).catch(() => undefined);
    } catch {
      // память вида недоступна: окно работает без запоминания
    }
  };

  function syncToggles(): void {
    for (const key of Object.keys(toggles) as (keyof SearchOptions)[]) toggles[key].setAttribute('aria-pressed', String(options[key]));
  }

  function syncActive(): void {
    if (rows.length) input.setAttribute('aria-activedescendant', `hit-${String(active)}`);
    else input.removeAttribute('aria-activedescendant');
  }

  function clearRows(summary = ''): void {
    rows = [];
    active = 0;
    status.textContent = summary;
    list.replaceChildren();
    syncActive();
  }

  function highlight(node: HTMLElement, text: string, range: MatchRange | null): void {
    if (range && range.end > range.start) node.append(text.slice(0, range.start), el('mark', { textContent: text.slice(range.start, range.end) }), text.slice(range.end));
    else node.textContent = text;
  }

  function row(index: number, title: string): HTMLElement {
    const node = el('div', { id: `hit-${String(index)}`, title, className: index === 0 ? 'hit active' : 'hit' });
    node.setAttribute('role', 'option');
    node.setAttribute('aria-selected', String(index === 0));
    node.setAttribute('data-index', String(index));
    return node;
  }

  function fill(found: Row[], nodes: HTMLElement[], summary: string): void {
    rows = found;
    active = 0;
    status.textContent = summary;
    list.replaceChildren(...nodes);
    syncActive();
  }

  const placeOf = (root: number, rel: string, name?: string): string => {
    const dir = name === undefined ? rel : rel.slice(0, rel.length - name.length).replace(/\/$/, '');
    return [roots.length > 1 ? (roots[root]?.label ?? '') : '', dir].filter(Boolean).join(' / ');
  };

  function showFiles(reply: FilesReply): void {
    const nodes = reply.hits.map((hit, index) => {
      const node = row(index, `${roots[hit.root]?.path ?? ''}/${hit.rel}`);
      const name = el('span', { className: 'name' });
      highlight(name, hit.name, hit.range);
      node.append(name, el('span', { className: 'dir', textContent: placeOf(hit.root, hit.rel, hit.name) }));
      return node;
    });
    fill(reply.hits.map((hit) => ({ path: `${roots[hit.root]?.path ?? ''}/${hit.rel}` })), nodes, resultSummary(reply.hits.length, reply.total));
  }

  function invalid(message: string): void {
    input.setAttribute('aria-invalid', 'true');
    clearRows(message);
  }

  async function runFiles(): Promise<void> {
    const mine = ++requested;
    if (!loaded) {
      clearRows('Загрузка…');
      const reply = (await ctx.commands.run('search.load', ticket).catch(() => null)) as LoadReply | null;
      if (mine !== requested || closed) return;
      if (reply === null || reply.stale) return;
      loaded = true;
    }
    const query = input.value.trim();
    const reply = (await ctx.commands.run('search.files', ticket, input.value, { ...options }).catch((error: unknown) => ({ hits: [], total: 0, count: 0, error: messageOf(error) }))) as FilesReply;
    if (mine !== requested || closed || reply.stale) return;
    if (reply.error) return invalid(reply.error);
    if (!query) return clearRows(`Файлов: ${String(reply.count)}. Введите часть имени`);
    showFiles(reply);
  }

  async function runLines(kind: 'text' | 'changes'): Promise<void> {
    const query = input.value.trim();
    if (!query) return clearRows('Введите запрос');
    const problem = queryProblem(query, options);
    if (problem) return invalid(problem);
    const mine = ++requested;
    clearRows('Поиск…');
    const command = kind === 'text' ? 'search.text' : 'search.changes';
    const replies = await Promise.all(
      roots.map((r) =>
        (ctx.commands.run(command, ticket, { root: r.path, query, options: { ...options } }) as Promise<LinesReply>).catch((error: unknown): LinesReply => ({ hits: [], truncated: false, error: messageOf(error) })),
      ),
    );
    if (mine !== requested || closed || replies.some((r) => r.cancelled || r.stale)) return;
    const hits: { root: number; hit: LinesReply['hits'][number] }[] = [];
    let truncated = false;
    const errors: string[] = [];
    replies.forEach((reply, root) => {
      truncated ||= reply.truncated;
      if (reply.error) errors.push(roots.length > 1 ? `${roots[root]?.label ?? ''}: ${reply.error}` : reply.error);
      for (const hit of reply.hits) hits.push({ root, hit });
    });
    if (!hits.length && errors.length) return invalid(errors[0] ?? '');
    const shown = hits.slice(0, 500);
    const nodes = shown.map(({ root, hit }, index) => {
      const node = row(index, `${roots[root]?.path ?? ''}/${hit.rel}:${String(hit.line)}`);
      if (hit.sign) node.append(el('span', { className: `sign ${hit.sign === '+' ? 'added' : 'removed'}`, textContent: hit.sign }));
      const text = el('span', { className: 'text' });
      highlight(text, hit.text, hit.range);
      node.append(text, el('span', { className: 'dir', textContent: placeOf(root, `${hit.rel}:${String(hit.line)}`) }));
      return node;
    });
    fill(
      shown.map(({ root, hit }) => ({ path: `${roots[root]?.path ?? ''}/${hit.rel}`, line: hit.line })),
      nodes,
      lineSummary(shown.length, truncated || hits.length > shown.length) + (errors.length ? `. ${errors[0] ?? ''}` : ''),
    );
  }

  function run(): void {
    clearTimeout(pause);
    input.removeAttribute('aria-invalid');
    if (!roots.length) return clearRows('Нет проекта с репозиториями');
    if (mode === 'files') void runFiles();
    else void runLines(mode);
  }

  /** Набор остановился: по файлам ищет главная часть сразу, по содержимому и изменениям - после паузы. */
  function schedule(): void {
    clearTimeout(pause);
    if (mode === 'files') run();
    else {
      requested++;
      pause = setTimeout(run, TYPING_PAUSE_MS);
    }
  }

  function setMode(next: Mode, focus: boolean): void {
    mode = next;
    // Ответ, начатый в прежнем виде, в новом не рисуется.
    requested++;
    clearTimeout(pause);
    remember();
    const info = INFO[next];
    tabs.selected = next;
    input.setAttribute('placeholder', info.placeholder);
    input.setAttribute('aria-label', info.placeholder);
    list.setAttribute('aria-label', info.list);
    clearRows();
    if (focus) {
      input.focus();
      run();
    }
  }

  function setActive(index: number): void {
    active = index;
    for (const node of list.querySelectorAll('[role="option"]')) {
      const on = Number(node.getAttribute('data-index')) === index;
      node.className = on ? 'hit active' : 'hit';
      node.setAttribute('aria-selected', String(on));
      if (on) (node as HTMLElement).scrollIntoView?.({ block: 'nearest' });
    }
    syncActive();
  }

  function choose(index: number): void {
    const found = rows[index];
    if (!found) return;
    const choice: Choice = found.line === undefined ? { path: found.path } : { path: found.path, line: found.line };
    void ctx.modal?.close(choice);
  }

  tabs.addEventListener('cy-select', (event) => {
    const id = (event as CustomEvent<{ id: string }>).detail.id;
    if (isMode(id) && id !== mode) setMode(id, true);
  });
  input.addEventListener('input', () => schedule());
  input.addEventListener('keydown', (event) => {
    const e = event as KeyboardEvent;
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const next = moveActive(e.key, active, rows.length);
    if (next !== null) {
      e.preventDefault();
      setActive(next);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(active);
    }
  });
  for (const key of Object.keys(toggles) as (keyof SearchOptions)[]) {
    toggles[key].addEventListener('click', () => {
      options[key] = !options[key];
      remember();
      syncToggles();
      run();
      input.focus();
    });
  }
  list.addEventListener('click', (event) => {
    const hit = (event.target as HTMLElement).closest('[role="option"]');
    if (hit) choose(Number(hit.getAttribute('data-index')));
  });

  const reopened = ctx.channel.onMessage((message) => {
    const m = message as ReopenMessage;
    if (m?.type !== 'reopen' || !isMode(m.mode)) return;
    if (m.mode !== mode) setMode(m.mode, true);
    else input.focus();
    input.select();
  });

  syncToggles();
  setMode(mode, false);
  input.focus();
  run();

  return {
    dispose: () => {
      closed = true;
      requested++;
      clearTimeout(pause);
      reopened.dispose();
      root.replaceChildren();
    },
  };
}

mount satisfies (root: HTMLElement, ctx: UiContext) => Disposable;
