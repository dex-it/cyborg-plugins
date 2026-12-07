import type { Disposable, UiContext } from '@cyborg-harness/contracts';
import { filterTree, flatten, installedTree, marketplaceTree, mcpTree, requestedDirs, slice, viewNote, type ExtData, type ExtNode, type ExtTab, type ExtView, type NodeAction } from '../extensions-model.ts';
import { basename } from '../paths.ts';
import { compileMatcher, queryProblem, type Matcher } from '../pattern.ts';
import { DEFAULT_HEIGHT, MAX_HEIGHT, MIN_HEIGHT, TABS, type OpenData } from '../protocol.ts';
import { marketplaceSourceProblem, type ActionReply, type ActionScope, type ExtensionsAction, type ExtensionsReply, type ProbeEntry, type ProbeReply } from '../shared.ts';
import { el } from './dom.ts';
import { bindTree, markItem, replaceTree } from './tree.ts';

// Окно «Расширения Claude Code» (src/renderer/extensions-dialog.ts ai-cyborg): магазины, плагины, скиллы и серверы MCP в границах сессии, проекта и всех проектов (фича 14).
// Вид ничего не читает и не запускает: это делает главная часть командами `claude-extensions.load`, `.probe`, `.act`. Вкладка, область и переключатели фильтра
// помнятся в памяти вида (`ctx.state`: бывшие `cyborg.extensions.tab`, `view`, `regex`, `caseSensitive` в localStorage).

const INFO: Record<ExtTab, { label: string; list: string }> = {
  marketplaces: { label: 'Магазины', list: 'Магазины плагинов и их плагины' },
  installed: { label: 'Установленные', list: 'Установленные плагины, скиллы, команды и агенты' },
  mcp: { label: 'MCP', list: 'Серверы MCP' },
};
const VIEWS: readonly { id: ExtView; label: string; title: string }[] = [
  { id: 'session', label: 'Сессия', title: 'Репозиторий активной сессии и общее для пользователя' },
  { id: 'project', label: 'Проект', title: 'Все репозитории проекта и общее для пользователя' },
  { id: 'everywhere', label: 'Везде', title: 'Только то, что действует во всех проектах и воркспейсах' },
];
const SCOPES: readonly { id: ActionScope; label: string }[] = [
  { id: 'user', label: 'Везде: для вас во всех проектах и воркспейсах' },
  { id: 'local', label: 'Локально: только для вас в репозитории' },
  { id: 'project', label: 'Проект: в .claude/settings.json репозитория, попадёт в коммит' },
];
/** Больше строк DOM не потянет без задержки; остальное находят фильтром. */
export const ROW_LIMIT = 1500;
const KEY_STEP = 16;

interface Remembered {
  tab?: ExtTab;
  view?: ExtView;
  regex?: boolean;
  caseSensitive?: boolean;
}

/** Что за форма открыта в панели действия. */
type Panel = { kind: 'node'; action: NodeAction } | { kind: 'market-manual' };

const EMPTY: ExtensionsReply = { claude: {}, marketplaces: [], plugins: [], standalone: [], mcp: [], problems: [] };

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function button(id: string, textContent: string, title = ''): HTMLButtonElement {
  const node = el('button', { id, textContent, title });
  node.setAttribute('type', 'button');
  return node;
}

function field(id: string, label: string, control: HTMLElement): { box: HTMLElement; caption: HTMLElement } {
  const caption = el('span', { textContent: label });
  const box = el('label', { id: `ext-action-${id}-field`, className: 'field' });
  box.append(caption, control);
  return { box, caption };
}

export function mount(root: HTMLElement, ctx: UiContext): Disposable {
  const data = ctx.modal?.data as OpenData | undefined;
  const context = data?.context ?? { repos: [], session: null };
  const saved = (ctx.state.value ?? {}) as Remembered;
  let tab: ExtTab = data?.tab ?? (TABS.includes(saved.tab as ExtTab) ? (saved.tab as ExtTab) : 'marketplaces');
  let chosenView: ExtView = VIEWS.some((v) => v.id === saved.view) ? (saved.view as ExtView) : 'session';
  const options = { regex: saved.regex === true, caseSensitive: saved.caseSensitive === true };

  let reply: ExtensionsReply = EMPTY;
  let loaded = false;
  const health = new Map<string, ProbeEntry>();
  const overrides = new Map<string, boolean>();
  let panel: Panel | null = null;
  let running = false;
  let message = '';
  /** Номер чтения: ответ прежнего чтения (окно закрыто, пошло новое чтение) не рисуется. */
  let ticket = 0;
  let closed = false;

  // ---------- разметка ----------

  const sheet = el('link', { rel: 'stylesheet', href: new URL('./extensions.css', import.meta.url).href });
  const page = el('div', { id: 'ext-dialog' });
  const tabs = Object.assign(document.createElement('cy-tabs'), { id: 'ext-tabs', tabs: TABS.map((id) => ({ id, label: INFO[id].label })), selected: tab }) as HTMLElement & { selected: string };
  tabs.setAttribute('label', 'Раздел');
  const bar = el('div', { className: 'ext-bar' });
  const views = el('div', { id: 'ext-views' });
  views.setAttribute('role', 'group');
  views.setAttribute('aria-label', 'Область');
  const viewButtons = VIEWS.map((v) => {
    const node = button(`ext-view-${v.id}`, v.label, v.title);
    node.className = 'toggle';
    node.addEventListener('click', () => setView(v.id));
    views.append(node);
    return { id: v.id, node };
  });
  const filter = el('input', { id: 'ext-filter', type: 'text', placeholder: 'Имя или описание', autocomplete: 'off', spellcheck: false });
  filter.setAttribute('aria-label', 'Фильтр по имени и описанию');
  const toggles = {
    caseSensitive: button('ext-case', 'Aa', 'Учитывать регистр'),
    regex: button('ext-regex', '.*', 'Регулярное выражение'),
  };
  for (const node of Object.values(toggles)) {
    node.className = 'toggle mono';
    node.setAttribute('aria-label', node.title);
  }
  bar.append(views, filter, toggles.caseSensitive, toggles.regex);
  const note = el('div', { id: 'ext-note' });
  const status = el('div', { id: 'ext-status' });
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  const tree = el('div', { id: 'ext-tree' });

  const form = el('div', { id: 'ext-action', hidden: true });
  form.setAttribute('role', 'group');
  form.setAttribute('aria-labelledby', 'ext-action-title');
  const formTitle = el('h3', { id: 'ext-action-title' });
  const formText = el('p', { id: 'ext-action-text' });
  const source = el('input', { id: 'ext-action-source', autocomplete: 'off', spellcheck: false });
  const sourceField = field('source', 'Адрес', source);
  const scope = el('select', { id: 'ext-action-scope' });
  const scopeOptions = SCOPES.map((s) => el('option', { value: s.id, textContent: s.label }));
  scope.append(...scopeOptions);
  const scopeField = field('scope', 'Куда', scope);
  const dir = el('select', { id: 'ext-action-dir' });
  const dirField = field('dir', 'Репозиторий', dir);
  const result = el('div', { id: 'ext-action-result' });
  result.setAttribute('role', 'status');
  result.setAttribute('aria-live', 'polite');
  const cancel = button('ext-action-cancel', 'Отмена');
  const run = button('ext-action-run', 'Выполнить');
  run.className = 'primary';
  const formButtons = el('div', { className: 'ext-action-buttons' });
  formButtons.append(cancel, run);
  form.append(formTitle, formText, sourceField.box, scopeField.box, dirField.box, result, formButtons);

  const footer = el('footer');
  const refresh = button('ext-refresh', 'Обновить', 'Перечитать магазины, плагины и серверы');
  const probeButton = button('ext-probe', 'Проверить связь', 'Запускает программы серверов и ходит по сети: перечень серверов Claude Code проверяет командой claude mcp list');
  const addMarket = button('ext-add-market', 'Подключить магазин…');
  const close = button('ext-close', 'Закрыть');
  footer.append(refresh, probeButton, addMarket, el('span', { className: 'spacer' }), close);
  const grip = el('div', { id: 'ext-grip', title: 'Потяните или нажимайте стрелки вверх и вниз, чтобы изменить высоту; двойной щелчок или Home - высота по умолчанию' });
  grip.setAttribute('role', 'button');
  grip.setAttribute('aria-label', 'Высота окна: стрелки вверх и вниз меняют, Home - высота по умолчанию');
  grip.tabIndex = 0;
  page.append(tabs, bar, note, status, tree, form, footer, grip);
  root.append(sheet, page);
  bindTree(tree);

  // ---------- показ ----------

  /** Область, которая действует: выбранная человеком, а «Сессия» без сессии - «Проект» (выбор при этом не затирается). */
  const view = (): ExtView => (chosenView === 'session' && !context.session ? 'project' : chosenView);

  const remember = (): void => {
    try {
      void Promise.resolve(ctx.state.set({ tab, view: chosenView, ...options } satisfies Remembered)).catch(() => undefined);
    } catch {
      // память вида недоступна: окно работает без запоминания
    }
  };

  function build(): ExtNode[] {
    const model: ExtData = { reply, health };
    if (tab === 'marketplaces') return marketplaceTree(model, view(), context);
    return tab === 'installed' ? installedTree(model, view(), context) : mcpTree(model, view(), context);
  }

  function rowOf(n: ExtNode, expanded: boolean | null): HTMLElement {
    const row = el('div', { className: `ext-row level-${String(n.level)} ${n.kind}` });
    markItem(row, n.key, n.level, expanded);
    if (n.description) row.title = n.description;
    const twisty = el('span', { className: 'twisty', textContent: expanded === null ? '' : expanded ? '▾' : '▸' });
    twisty.setAttribute('aria-hidden', 'true');
    row.append(twisty, el('span', { className: 'ext-label', textContent: n.label }), el('span', { className: 'ext-desc', textContent: n.description ?? '' }));
    const meta = el('span', { className: 'ext-meta' });
    for (const badge of n.badges) meta.append(el('span', { className: 'ext-badge', textContent: badge }));
    if (n.detail) meta.append(el('span', { textContent: n.detail }));
    for (const { label, action } of n.actions) {
      const node = el('button', { textContent: label });
      node.setAttribute('type', 'button');
      node.addEventListener('click', (event) => {
        event.stopPropagation();
        act(action);
      });
      meta.append(node);
    }
    row.append(meta);
    if (expanded !== null) {
      row.addEventListener('click', () => {
        overrides.set(n.key, !expanded);
        render();
      });
    }
    return row;
  }

  function render(): void {
    if (closed) return;
    tabs.selected = tab;
    tree.setAttribute('aria-label', INFO[tab].list);
    for (const v of viewButtons) {
      v.node.setAttribute('aria-pressed', String(v.id === view()));
      v.node.disabled = v.id === 'session' && !context.session;
    }
    toggles.caseSensitive.setAttribute('aria-pressed', String(options.caseSensitive));
    toggles.regex.setAttribute('aria-pressed', String(options.regex));
    probeButton.hidden = tab !== 'mcp';
    addMarket.hidden = tab !== 'marketplaces';
    note.textContent = viewNote(view(), context);

    filter.removeAttribute('aria-invalid');
    let matcher: (Matcher & { ok: true }) | null = null;
    let problem: string | null = null;
    const query = filter.value.trim();
    if (query) {
      problem = queryProblem(query, options);
      const compiled = problem ? null : compileMatcher(query, options);
      if (compiled && !compiled.ok) problem = compiled.error;
      else if (compiled) matcher = compiled;
    }
    if (problem) filter.setAttribute('aria-invalid', 'true');

    const nodes = loaded ? filterTree(build(), matcher) : [];
    const { rows, hidden } = flatten(nodes, overrides, ROW_LIMIT);
    replaceTree(tree, rows.map((row) => rowOf(row.node, row.expanded)));

    const lines: string[] = [];
    if (problem) lines.push(problem);
    else if (!loaded) lines.push('Читаю магазины, плагины и серверы…');
    else if (!rows.length) lines.push(query ? 'Нет совпадений' : 'Пусто');
    if (hidden) lines.push(`Показаны первые ${String(ROW_LIMIT)}, уточните запрос`);
    if (message) lines.push(message);
    if (loaded) {
      if (reply.claude.problem) lines.push(reply.claude.problem);
      lines.push(...reply.problems.slice(0, 2));
      if (reply.claude.version && !lines.length) lines.push(`Claude Code ${reply.claude.version}`);
    }
    status.textContent = lines.join('. ');
  }

  // ---------- чтение и проверка связи ----------

  async function reload(): Promise<void> {
    const mine = ++ticket;
    loaded = false;
    render();
    let next: ExtensionsReply;
    try {
      next = (await ctx.commands.run('claude-extensions.load', { dirs: requestedDirs(context) })) as ExtensionsReply;
    } catch (error) {
      next = { ...EMPTY, claude: { problem: messageOf(error) } };
    }
    if (mine !== ticket || closed) return;
    reply = next;
    loaded = true;
    render();
  }

  async function probe(): Promise<void> {
    const mine = ticket;
    const current = view();
    const dirs: (string | null)[] = current === 'everywhere' ? [null] : current === 'session' && context.session ? [context.session.root] : context.repos.length ? context.repos : [null];
    message = 'Проверяю связь: серверы запускаются…';
    render();
    const errors: string[] = [];
    for (const target of dirs) {
      const answer = (await ctx.commands.run('claude-extensions.probe', target).catch((error: unknown): ProbeReply => ({ entries: [], error: messageOf(error) }))) as ProbeReply;
      if (mine !== ticket || closed) return;
      for (const entry of answer.entries) health.set(entry.name, entry);
      if (answer.error) errors.push(answer.error);
    }
    message = errors.length ? `Проверка: ${errors[0] ?? ''}` : `Связь проверена: ${String(health.size)}`;
    render();
  }

  // ---------- действия ----------

  function act(action: NodeAction): void {
    if (action.type === 'open-url') {
      void ctx.commands.run('claude-extensions.link', action.url).catch((error: unknown) => {
        message = messageOf(error);
        render();
      });
      return;
    }
    openPanel({ kind: 'node', action });
  }

  function openPanel(next: Panel): void {
    panel = next;
    running = false;
    result.textContent = '';
    result.className = '';
    run.disabled = false;
    cancel.textContent = 'Отмена';
    source.value = '';
    let fields = { source: false, scope: false };
    if (next.kind === 'market-manual') {
      formTitle.textContent = 'Подключить магазин';
      formText.textContent = 'Магазин - каталог плагинов. Подключение скачивает каталог и ничего не устанавливает. Подключайте магазины, которым доверяете: плагины из них запускают программы с вашими правами.';
      sourceField.caption.textContent = 'Адрес: владелец/репозиторий, https-адрес, git@хост:путь или путь на этом компьютере';
      run.textContent = 'Подключить';
      fields = { source: true, scope: true };
    } else {
      const a = next.action;
      run.textContent = 'Выполнить';
      if (a.type === 'install') {
        formTitle.textContent = `Установить ${a.plugin}`;
        formText.textContent = 'Claude Code скачает плагин из магазина. Плагин может запускать программы и серверы MCP с вашими правами: ставьте плагины, которым доверяете. Запущенные сессии подхватят его после /reload-plugins, новые - сразу.';
        fields = { source: false, scope: true };
      } else if (a.type === 'uninstall') {
        formTitle.textContent = `Удалить ${a.plugin.id}`;
        formText.textContent = `Область: ${a.plugin.scope}${a.plugin.dir ? `, ${basename(a.plugin.dir)}` : ''}. Claude Code удалит плагин из этой области вместе с его данными.`;
      } else if (a.type === 'market-remove') {
        formTitle.textContent = `Отключить магазин ${a.market.name}`;
        formText.textContent = `Claude Code отключит магазин и удалит установленные из него плагины${a.installed.length ? `: ${a.installed.join(', ')}` : ' (установленных нет)'}. Вместе с плагинами удаляются их настройки и данные.`;
      } else if (a.type === 'market-add') {
        formTitle.textContent = `Подключить магазин ${a.name}`;
        formText.textContent = 'Магазин - каталог плагинов. Подключение скачивает каталог и ничего не устанавливает. Подключайте магазины, которым доверяете.';
        source.value = a.source;
        sourceField.caption.textContent = 'Адрес';
        fields = { source: true, scope: true };
      }
    }
    sourceField.box.hidden = !fields.source;
    scopeField.box.hidden = !fields.scope;
    const repos = [...new Set([...(context.session ? slice('session', context).own : []), ...context.repos])];
    dir.replaceChildren(...repos.map((path) => el('option', { value: path, textContent: basename(path), title: path })));
    dir.value = repos[0] ?? '';
    scope.value = view() === 'everywhere' || !context.repos.length ? 'user' : 'local';
    syncPanelFields();
    form.hidden = false;
    (fields.source ? source : run).focus();
  }

  /** Репозиторий нужен только для областей «Проект» и «Локально». */
  function syncPanelFields(): void {
    dirField.box.hidden = scopeField.box.hidden === true || scope.value === 'user';
    const noRepos = !context.repos.length && !context.session;
    for (const option of scopeOptions) option.disabled = option.value !== 'user' && noRepos;
  }

  function closePanel(): void {
    panel = null;
    form.hidden = true;
  }

  const chosen = (): { scope: ActionScope; dir?: string } => {
    const value = scope.value as ActionScope;
    return value === 'user' ? { scope: value } : { scope: value, dir: dir.value };
  };

  async function runPanel(): Promise<void> {
    const current = panel;
    if (!current || running) return;
    const again = (text: string): void => {
      result.textContent = text;
      result.className = 'failed';
      run.disabled = false;
    };
    let action: ExtensionsAction;
    if (current.kind === 'market-manual' || current.action.type === 'market-add') {
      const value = source.value.trim();
      const problem = marketplaceSourceProblem(value);
      if (problem) return again(problem);
      action = { kind: 'marketplace-add', source: value, ...chosen() };
    } else {
      const a = current.action;
      if (a.type === 'install') action = { kind: 'install', plugin: a.plugin, ...chosen() };
      else if (a.type === 'uninstall') action = { kind: 'uninstall', plugin: a.plugin.id, scope: a.plugin.scope as ActionScope, ...(a.plugin.dir ? { dir: a.plugin.dir } : {}) };
      else if (a.type === 'market-remove') action = { kind: 'marketplace-remove', name: a.market.name };
      else return again('Действие не поддержано');
    }
    running = true;
    run.disabled = true;
    result.className = '';
    result.textContent = 'Выполняется…';
    const answer = (await ctx.commands.run('claude-extensions.act', action).catch((error: unknown): ActionReply => ({ ok: false, message: messageOf(error) }))) as ActionReply;
    running = false;
    if (closed) return;
    if (!answer.ok) return again(answer.message);
    result.textContent = answer.message;
    cancel.textContent = 'Закрыть';
    void reload();
  }

  // ---------- высота окна ----------

  const heightNow = (): number => (typeof window === 'object' && window.innerHeight ? window.innerHeight : height);
  let height = data?.height ?? DEFAULT_HEIGHT;

  function resize(next: number): void {
    height = Math.round(Math.max(MIN_HEIGHT, Math.min(next, MAX_HEIGHT)));
    void ctx.modal?.resize({ height }).catch(() => undefined);
  }

  const keep = (): void => void ctx.commands.run('claude-extensions.size', height).catch(() => undefined);

  const reset = (): void => {
    resize(DEFAULT_HEIGHT);
    keep();
  };

  grip.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    grip.setPointerCapture?.(event.pointerId);
    const from = heightNow();
    // Окно растёт под курсором, поэтому сдвиг считается по экрану, а не по координатам фрейма.
    const start = event.screenY;
    let moved = false;
    const move = (e: PointerEvent): void => {
      if (e.screenY === start) return;
      moved = true;
      resize(from + e.screenY - start);
    };
    const up = (): void => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      grip.removeEventListener('pointercancel', up);
      // Щелчок без сдвига не закрепляет высоту.
      if (moved) keep();
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
    grip.addEventListener('pointercancel', up);
  });
  grip.addEventListener('dblclick', reset);
  grip.addEventListener('keydown', (event) => {
    if (event.key === 'Home') {
      event.preventDefault();
      reset();
      return;
    }
    const step = event.shiftKey ? KEY_STEP * 4 : KEY_STEP;
    const delta = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
    if (!delta) return;
    event.preventDefault();
    resize(heightNow() + delta);
    keep();
  });

  // ---------- события ----------

  function setTab(next: ExtTab): void {
    tab = next;
    remember();
    closePanel();
    overrides.clear();
    render();
  }

  function setView(next: ExtView): void {
    if (next === 'session' && !context.session) return;
    chosenView = next;
    remember();
    overrides.clear();
    render();
  }

  tabs.addEventListener('cy-select', (event) => {
    const id = (event as CustomEvent<{ id: string }>).detail.id as ExtTab;
    if (TABS.includes(id) && id !== tab) setTab(id);
  });
  filter.addEventListener('input', () => {
    overrides.clear();
    render();
  });
  for (const key of ['caseSensitive', 'regex'] as const) {
    toggles[key].addEventListener('click', () => {
      options[key] = !options[key];
      remember();
      overrides.clear();
      render();
    });
  }
  refresh.addEventListener('click', () => void reload());
  probeButton.addEventListener('click', () => void probe());
  addMarket.addEventListener('click', () => openPanel({ kind: 'market-manual' }));
  close.addEventListener('click', () => void ctx.modal?.close());
  cancel.addEventListener('click', closePanel);
  scope.addEventListener('change', syncPanelFields);
  run.addEventListener('click', () => void runPanel());
  source.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void runPanel();
    }
  });
  // Escape сначала закрывает форму действия, и только потом окно (окно открыто с `escape: "view"`).
  page.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    if (panel) closePanel();
    else void ctx.modal?.close();
  });

  render();
  filter.focus();
  void reload();

  return {
    dispose: () => {
      closed = true;
      ticket++;
      root.replaceChildren();
    },
  };
}

mount satisfies (root: HTMLElement, ctx: UiContext) => Disposable;
