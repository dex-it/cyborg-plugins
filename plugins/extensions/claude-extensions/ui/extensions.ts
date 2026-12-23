import type { Disposable, UiContext } from '@cyborg-harness/contracts';
import { filterTree, flatten, hubTree, installedTree, marketplaceTree, mcpTree, requestedDirs, slice, viewNote, type ExtData, type ExtNode, type ExtTab, type ExtView, type NodeAction } from '../extensions-model.ts';
import { basename } from '../paths.ts';
import { compileMatcher, queryProblem, type Matcher } from '../pattern.ts';
import { DEFAULT_HEIGHT, DEFAULT_WIDTH, MAX_HEIGHT, MAX_WIDTH, MIN_HEIGHT, MIN_WIDTH, TABS, type OpenData } from '../protocol.ts';
import { marketplaceSourceProblem, type ActionReply, type ActionScope, type BuiltinPlugin, type ExtensionsAction, type ExtensionsReply, type Hub, type HubContent, type HubOp, type ProbeEntry, type ProbeReply, type UsageCount, type UsageReply } from '../shared.ts';
import { ago } from './ago.ts';
import { el } from './dom.ts';
import { bindTree, markItem, replaceTree } from './tree.ts';

// Окно «Расширения Claude Code» (src/renderer/extensions-dialog.ts ai-cyborg): магазины, плагины, скиллы и серверы MCP в границах сессии, проекта и всех проектов (фича 14).
// Вид ничего не читает и не запускает: это делает главная часть командами `claude-extensions.load`, `.probe`, `.act`. Вкладка, область и переключатели фильтра
// помнятся в памяти вида (`ctx.state`: бывшие `cyborg.extensions.tab`, `view`, `regex`, `caseSensitive` в localStorage).

const INFO: Record<ExtTab, { label: string; list: string }> = {
  marketplaces: { label: 'Магазины', list: 'Магазины плагинов и их плагины' },
  installed: { label: 'Установленные', list: 'Установленные плагины, скиллы, команды и агенты' },
  mcp: { label: 'MCP', list: 'Серверы MCP' },
  hubs: { label: 'Хабы', list: 'Хабы магазинов' },
};
const HUBS_NOTE = 'Хаб - список магазинов, в котором ищут магазин и откуда его подключают. Хабы общие для всех воркспейсов; в списках GitHub магазины не проверялись Anthropic.';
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
type Panel = { kind: 'node'; action: NodeAction } | { kind: 'market-manual' } | { kind: 'hub-add' };

type HubsOutcome = { hubs?: Hub[]; error?: string };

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

function callsLabel(calls: UsageCount): HTMLElement {
  if (!calls.count) return el('span', { className: 'ext-usage none', textContent: 'не вызывался', title: 'В журналах сессий Claude Code на этом компьютере вызовов нет' });
  const last = calls.last ? `; последний ${new Date(calls.last).toLocaleString('ru-RU')}` : '';
  return el('span', {
    className: 'ext-usage',
    textContent: `вызовов ${String(calls.count)}${calls.last ? ` · ${ago(calls.last, Date.now())}` : ''}`,
    title: `Вызовов по журналам сессий Claude Code на этом компьютере: ${String(calls.count)}${last}`,
  });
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
  let hubs: Hub[] = [];
  // Растёт с каждым добавлением и удалением хаба: чтение, начатое раньше, не возвращает прежний список.
  let hubsRevision = 0;
  let builtins: BuiltinPlugin[] = [];
  const hubContent = new Map<string, HubContent>();
  let usage: UsageReply | null = null;
  let usageLoading = false;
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
  const name = el('input', { id: 'ext-action-name', autocomplete: 'off', spellcheck: false });
  const nameField = field('name', 'Название', name);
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
  form.append(formTitle, formText, nameField.box, sourceField.box, scopeField.box, dirField.box, result, formButtons);

  const footer = el('footer');
  const refresh = button('ext-refresh', 'Обновить', 'Перечитать магазины, плагины и серверы');
  const probeButton = button('ext-probe', 'Проверить связь', 'Запускает программы серверов и ходит по сети: перечень серверов Claude Code проверяет командой claude mcp list');
  const addMarket = button('ext-add-market', 'Подключить магазин…');
  const addHub = button('ext-add-hub', 'Добавить хаб…');
  const close = button('ext-close', 'Закрыть');
  footer.append(refresh, probeButton, addMarket, addHub, el('span', { className: 'spacer' }), close);
  const grip = el('div', { id: 'ext-grip', title: 'Потяните или нажимайте стрелки, чтобы изменить размер окна; двойной щелчок или Home - размер по умолчанию' });
  grip.setAttribute('role', 'button');
  grip.setAttribute('aria-label', 'Размер окна: стрелки меняют, Home - размер по умолчанию');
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
    const model: ExtData = { reply, hubs, hubContent, health, builtins, usage: usage?.calls ?? null };
    if (tab === 'hubs') return hubTree(model);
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
    if (n.calls) meta.append(callsLabel(n.calls));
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
    const onHubs = tab === 'hubs';
    views.hidden = onHubs;
    addMarket.hidden = tab !== 'marketplaces' && !onHubs;
    addHub.hidden = !onHubs;
    note.textContent = onHubs ? HUBS_NOTE : viewNote(view(), context);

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

    // Пока идёт перечитывание, прежнее содержимое остаётся на экране.
    const nodes = loaded || onHubs || reply !== EMPTY ? filterTree(build(), matcher) : [];
    const { rows, hidden } = flatten(nodes, overrides, ROW_LIMIT);
    replaceTree(tree, rows.map((row) => rowOf(row.node, row.expanded)));

    const lines: string[] = [];
    if (problem) lines.push(problem);
    else if (!loaded && !onHubs) lines.push('Читаю магазины, плагины и серверы…');
    else if (!rows.length) lines.push(query ? 'Нет совпадений' : 'Пусто');
    if (hidden) lines.push(`Показаны первые ${String(ROW_LIMIT)}, уточните запрос`);
    if (message) lines.push(message);
    if (loaded && !onHubs) {
      if (reply.claude.problem) lines.push(reply.claude.problem);
      lines.push(...reply.problems.slice(0, 2));
      if (usageLoading && tab !== 'marketplaces') lines.push('Считаю вызовы по журналам сессий…');
      else if (usage?.error) lines.push(usage.error);
      if (reply.claude.version && !lines.length) lines.push(`Claude Code ${reply.claude.version}`);
    }
    status.textContent = lines.join('. ');
  }

  // ---------- чтение и проверка связи ----------

  /** Окно открыто: пока читается заново, показывается прошлое чтение тех же каталогов. */
  async function showLast(): Promise<void> {
    const last = (await ctx.commands.run('claude-extensions.last', { dirs: requestedDirs(context) }).catch(() => null)) as ExtensionsReply | null;
    if (last === null || loaded || closed) return;
    reply = last;
    render();
  }

  async function reload(force = false): Promise<void> {
    const mine = ++ticket;
    const revision = hubsRevision;
    if (force) hubContent.clear();
    loaded = false;
    render();
    const listed = ctx.commands.run('claude-extensions.hubs-list').then(
      (list) => list as Hub[],
      (error: unknown) => {
        message = `Хабы: ${messageOf(error)}`;
        return hubs;
      },
    );
    // Владельцы встроенных плагинов могут отсутствовать: без них группы просто нет.
    const shipped = ctx.commands.run('claude-extensions.builtins').then(
      (list) => list as BuiltinPlugin[],
      (): BuiltinPlugin[] => [],
    );
    let next: ExtensionsReply;
    try {
      next = (await ctx.commands.run('claude-extensions.load', { dirs: requestedDirs(context) })) as ExtensionsReply;
    } catch (error) {
      next = { ...EMPTY, claude: { problem: messageOf(error) } };
    }
    const found = await listed;
    const own = await shipped;
    if (mine !== ticket || closed) return;
    reply = next;
    if (revision === hubsRevision) hubs = found;
    builtins = own;
    loaded = true;
    render();
    void loadUsage();
    if (tab === 'hubs') void loadHubs(force);
  }

  /** Отдельно от reload: первый проход по журналам сессий идёт десятки секунд и не держит список. */
  async function loadUsage(): Promise<void> {
    if (usageLoading) return;
    usageLoading = true;
    render();
    try {
      usage = (await ctx.commands.run('claude-extensions.usage')) as UsageReply;
    } catch (error) {
      usage = { calls: {}, files: 0, error: `Статистика вызовов: ${messageOf(error)}` };
    } finally {
      usageLoading = false;
    }
    render();
  }

  async function loadHubs(force: boolean): Promise<void> {
    const mine = ticket;
    const pending = hubs.filter((hub) => hub.enabled && (force || !hubContent.has(hub.id)));
    await Promise.all(
      pending.map(async (hub) => {
        const content = (await ctx.commands.run('claude-extensions.hubs-fetch', hub.id, force).catch((error: unknown): HubContent => ({ entries: [], error: messageOf(error) }))) as HubContent;
        if (mine !== ticket || closed) return;
        hubContent.set(hub.id, content);
        render();
      }),
    );
  }

  async function toggleBuiltin(plugin: BuiltinPlugin): Promise<void> {
    const enable = !plugin.enabled;
    const result = (await ctx.commands.run('claude-extensions.builtin-set', plugin.name, enable).catch((error: unknown) => ({ error: messageOf(error) }))) as { plugins?: BuiltinPlugin[]; error?: string };
    if (closed) return;
    if (result.plugins) builtins = result.plugins;
    message = result.error ?? `${plugin.name} ${enable ? 'включён' : 'выключен'} для новых сессий Cyborg; открытые сессии не меняются`;
    render();
  }

  // ---------- хабы ----------

  const changeHubs = async (op: HubOp): Promise<HubsOutcome> =>
    (await ctx.commands.run('claude-extensions.hubs-change', op).catch((error: unknown): HubsOutcome => ({ error: messageOf(error) }))) as HubsOutcome;

  function afterHubChange(outcome: HubsOutcome): void {
    if (outcome.error) message = outcome.error;
    else if (outcome.hubs) {
      message = '';
      hubs = outcome.hubs;
      hubsRevision++;
    }
    render();
    if (tab === 'hubs') void loadHubs(false);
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
    if (action.type === 'builtin-toggle') {
      void toggleBuiltin(action.plugin);
      return;
    }
    if (action.type === 'hub-toggle') {
      void changeHubs({ op: action.hub.enabled ? 'disable' : 'enable', id: action.hub.id }).then(afterHubChange);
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
    name.value = '';
    source.value = '';
    let fields = { name: false, source: false, scope: false };
    if (next.kind === 'hub-add') {
      formTitle.textContent = 'Добавить хаб';
      formText.textContent = 'Хаб - JSON-файл по https-адресу со списком магазинов: {"name": "…", "marketplaces": [{"name", "description", "source": {"source": "github", "repo": "владелец/репозиторий"}}]}. Файл только читается, магазины подключаются отдельно и по вашей команде. Хост хаба нужно разрешить в настройке hubHosts плагина.';
      sourceField.caption.textContent = 'Адрес файла хаба (https)';
      run.textContent = 'Добавить';
      fields = { name: true, source: true, scope: false };
    } else if (next.kind === 'market-manual') {
      formTitle.textContent = 'Подключить магазин';
      formText.textContent = 'Магазин - каталог плагинов. Подключение скачивает каталог и ничего не устанавливает. Подключайте магазины, которым доверяете: плагины из них запускают программы с вашими правами.';
      sourceField.caption.textContent = 'Адрес: владелец/репозиторий, https-адрес, git@хост:путь или путь на этом компьютере';
      run.textContent = 'Подключить';
      fields = { name: false, source: true, scope: true };
    } else {
      const a = next.action;
      run.textContent = 'Выполнить';
      if (a.type === 'install') {
        formTitle.textContent = `Установить ${a.plugin}`;
        formText.textContent = 'Claude Code скачает плагин из магазина. Плагин может запускать программы и серверы MCP с вашими правами: ставьте плагины, которым доверяете. Запущенные сессии подхватят его после /reload-plugins, новые - сразу.';
        fields = { name: false, source: false, scope: true };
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
        fields = { name: false, source: true, scope: true };
      } else if (a.type === 'hub-remove') {
        formTitle.textContent = `Удалить хаб ${a.hub.name}`;
        formText.textContent = 'Хаб пропадёт из списка. Подключённые из него магазины останутся.';
      }
    }
    nameField.box.hidden = !fields.name;
    sourceField.box.hidden = !fields.source;
    scopeField.box.hidden = !fields.scope;
    const repos = [...new Set([...(context.session ? slice('session', context).own : []), ...context.repos])];
    dir.replaceChildren(...repos.map((path) => el('option', { value: path, textContent: basename(path), title: path })));
    dir.value = repos[0] ?? '';
    scope.value = view() === 'everywhere' || !context.repos.length ? 'user' : 'local';
    syncPanelFields();
    form.hidden = false;
    (fields.name ? name : fields.source ? source : run).focus();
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
    const finish = (text: string): void => {
      result.textContent = text;
      result.className = '';
      cancel.textContent = 'Закрыть';
    };
    const hubOp: HubOp | null =
      current.kind === 'hub-add'
        ? { op: 'add', name: name.value, url: source.value }
        : current.kind === 'node' && current.action.type === 'hub-remove'
          ? { op: 'remove', id: current.action.hub.id }
          : null;
    if (hubOp) {
      running = true;
      run.disabled = true;
      const outcome = await changeHubs(hubOp);
      running = false;
      if (closed) return;
      if (outcome.error) return again(outcome.error);
      afterHubChange(outcome);
      return finish(hubOp.op === 'add' ? 'Хаб добавлен' : 'Хаб удалён');
    }
    if (current.kind === 'hub-add') return;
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
    finish(answer.message);
    hubContent.clear();
    void reload();
  }

  // ---------- размер окна ----------

  const heightNow = (): number => (typeof window === 'object' && window.innerHeight ? window.innerHeight : height);
  let height = data?.height ?? DEFAULT_HEIGHT;
  let width = data?.width ?? DEFAULT_WIDTH;
  /** Окно не шире 90% окна приложения: запомненная ширина может быть больше видимой, тогда правка начинается с видимой. */
  const widthNow = (): number => (typeof window === 'object' && window.innerWidth && width - window.innerWidth > 40 ? window.innerWidth : width);
  const clamp = (value: number, min: number, max: number): number => Math.round(Math.max(min, Math.min(value, max)));

  function resize(nextWidth: number, nextHeight: number): void {
    width = clamp(nextWidth, MIN_WIDTH, MAX_WIDTH);
    height = clamp(nextHeight, MIN_HEIGHT, MAX_HEIGHT);
    void ctx.modal?.resize({ height, width }).catch(() => undefined);
  }

  const keep = (): void => void ctx.commands.run('claude-extensions.size', height, width).catch(() => undefined);

  const reset = (): void => {
    resize(DEFAULT_WIDTH, DEFAULT_HEIGHT);
    keep();
  };

  grip.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    grip.setPointerCapture?.(event.pointerId);
    const from = { width: widthNow(), height: heightNow() };
    // Окно растёт под курсором, поэтому сдвиг считается по экрану, а не по координатам фрейма.
    const start = { x: event.screenX, y: event.screenY };
    let moved = false;
    const move = (e: PointerEvent): void => {
      if (e.screenX === start.x && e.screenY === start.y) return;
      moved = true;
      // Окно стоит по центру: правый край идёт за курсором, только если ширина растёт вдвое быстрее.
      resize(from.width + 2 * (e.screenX - start.x), from.height + e.screenY - start.y);
    };
    const up = (): void => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      grip.removeEventListener('pointercancel', up);
      // Щелчок без сдвига не закрепляет размер.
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
    const delta = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[event.key];
    if (!delta) return;
    event.preventDefault();
    resize(widthNow() + 2 * (delta[0] ?? 0), heightNow() + (delta[1] ?? 0));
    keep();
  });

  // ---------- события ----------

  function setTab(next: ExtTab): void {
    tab = next;
    remember();
    closePanel();
    overrides.clear();
    render();
    if (next === 'hubs') void loadHubs(false);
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
  refresh.addEventListener('click', () => void reload(true));
  addHub.addEventListener('click', () => openPanel({ kind: 'hub-add' }));
  probeButton.addEventListener('click', () => void probe());
  addMarket.addEventListener('click', () => openPanel({ kind: 'market-manual' }));
  close.addEventListener('click', () => void ctx.modal?.close());
  cancel.addEventListener('click', closePanel);
  scope.addEventListener('change', syncPanelFields);
  run.addEventListener('click', () => void runPanel());
  for (const input of [name, source]) {
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        void runPanel();
      }
    });
  }
  // Escape сначала закрывает форму действия, и только потом окно (окно открыто с `escape: "view"`).
  page.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    if (panel) closePanel();
    else void ctx.modal?.close();
  });

  render();
  filter.focus();
  void showLast();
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
