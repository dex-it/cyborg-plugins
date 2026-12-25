import type { Disposable, UiContext } from '@cyborg-harness/contracts';
import type { Card, IssueDetailView, IssueRow, JiraSection, MrRow, MrSection } from '../status-card.ts';
import { reloadLabel } from '../status-card.ts';
import type { CardState, DetailsAnswer, ToCardView } from '../status-activate.ts';
import { cy, el, messageOf } from './status-dom.ts';
import { NO_LAUNCH, ownButtons, readLaunch } from './launch.ts';

// Вид `status-card` (окно, Escape принадлежит виду): карточка «Статус» (FR-11002, FR-11005..FR-11009; src/renderer/status.ts ai-cyborg, `render`).
// Карточку целиком строит главная часть (`buildCard`), вид только рисует её через textContent и шлёт команды: «Обновить», детали задачи, «Начать» и кнопки MR, открыть в браузере.
// Состояние вида - детали раскрытых задач (какие раскрыты, помнит главная часть); данные приходят сообщением `card` при каждой перемене снимка. Нажатие вне карточки и Escape закрывают окно.

type DetailState = IssueDetailView | 'loading' | { error: string };

export function mount(root: HTMLElement, ctx: UiContext): Disposable {
  const modal = ctx.modal;
  let card = modal?.data as Card | undefined;
  const expanded = new Set<string>();
  const details = new Map<string, DetailState>();
  const errors = new Map<string, string>();
  /** Номер последнего запроса деталей задачи: запоздавший ответ, в том числе запрошенный до «Обновить», отбрасывается. */
  const asked = new Map<string, number>();
  let asks = 0;
  /** Раскрытое в прошлый раз берётся из первой карточки с данными. */
  let restored = false;
  let failure = '';
  let disposed = false;
  let launch = NO_LAUNCH;

  const sheet = el('link', { rel: 'stylesheet', href: new URL('./status.css', import.meta.url).href });
  const box = el('div', { className: 'card' });
  let body: HTMLElement | undefined;
  box.tabIndex = -1;
  root.append(sheet, box);

  const run = (command: string, ...args: unknown[]): Promise<unknown> => ctx.commands.run(command, ...args);
  const close = (): void => void modal?.close().catch(() => undefined);
  const fail = (error: unknown): void => {
    failure = messageOf(error);
    render();
  };

  /** Действие над записью: окно закрывается, когда служба приняла (сессия открыта либо человек выбрал репозиторий); отказ остаётся в карточке. */
  const start = (kind: 'mr' | 'jira', key: string, intent?: string, button?: string): void => {
    failure = '';
    void run('trackers.status.start', kind, button === undefined ? key : { key, button }, ...(intent ? [intent] : []))
      .then(() => close())
      .catch(fail);
  };

  const loadLaunch = (): void =>
    void readLaunch(run).then((next) => {
      // Набора не прибавилось - карточка не перерисовывается.
      if (disposed || JSON.stringify(next) === JSON.stringify(launch)) return;
      launch = next;
      render();
    });

  function load(key: string): void {
    const ticket = ++asks;
    asked.set(key, ticket);
    details.set(key, 'loading');
    const settle = (next: DetailState): void => {
      if (disposed || asked.get(key) !== ticket) return;
      details.set(key, next);
      render();
    };
    void run('trackers.status.details', key).then(
      (answer) => settle('view' in (answer as DetailsAnswer) ? (answer as { view: IssueDetailView }).view : { error: (answer as { error: string }).error }),
      (error: unknown) => settle({ error: messageOf(error) }),
    );
  }

  function toggle(row: IssueRow): void {
    const open = !expanded.has(row.key);
    void run('trackers.status.expand', row.key, open)?.catch(fail);
    if (open) {
      expanded.add(row.key);
      if (!details.has(row.key)) load(row.key);
    } else expanded.delete(row.key);
    render();
  }

  function restore(): void {
    if (restored || disposed || !card || card.pending) return;
    restored = true;
    for (const key of card.expanded) {
      expanded.add(key);
      load(key);
    }
  }

  /** «Обновить»: загруженные детали и ошибки открытия сбрасываются, раскрытые задачи перечитываются по свежему списку. */
  function reloadCard(): void {
    details.clear();
    errors.clear();
    asked.clear();
    render();
    void run('trackers.status.reload')
      .catch(fail)
      .finally(() => {
        if (disposed) return;
        for (const key of expanded) load(key);
        render();
      });
  }

  function detailsBox(row: IssueRow): HTMLElement {
    const out = el('div', { className: 'status-details' });
    const entry = details.get(row.key);
    if (!entry || entry === 'loading') {
      out.append(el('p', { className: 'status-note', textContent: 'Загрузка…' }));
      return out;
    }
    if ('error' in entry) out.append(el('p', { className: 'status-note error', textContent: entry.error }));
    else {
      for (const fact of entry.facts) out.append(el('div', { className: 'status-fact', textContent: fact }));
      out.append(el('div', { className: 'status-description', textContent: entry.description }));
      if (entry.commentsTitle) {
        out.append(el('div', { className: 'status-group', textContent: entry.commentsTitle }));
        for (const c of entry.comments) out.append(el('div', { className: 'status-comment-head', textContent: c.head }), el('div', { className: 'status-comment', textContent: c.text }));
      }
    }
    const browse = cy('cy-button', { textContent: 'Открыть в Jira' });
    browse.addEventListener('click', () => {
      void run('trackers.status.browse', 'jira', row.key).then((result) => {
        const error = (result as { error?: string }).error;
        if (error) errors.set(row.key, `Браузер не открылся: ${error}`);
        else errors.delete(row.key);
        render();
      }).catch(fail);
    });
    out.append(browse);
    const error = errors.get(row.key);
    if (error) out.append(el('p', { className: 'status-note error', textContent: error }));
    return out;
  }

  function issueItem(row: IssueRow): HTMLElement {
    const item = el('div', { className: 'status-item' });
    const line = el('div', { className: 'status-row' });
    const main = el('div', { className: 'status-main' });
    const title = el('div', { className: 'status-title' });
    const open = expanded.has(row.key);
    const key = el('button', { className: 'status-link', textContent: row.key, title: open ? 'Свернуть детали' : 'Показать детали задачи' });
    key.setAttribute('aria-expanded', String(open));
    key.addEventListener('click', () => toggle(row));
    title.append(key, el('span', { textContent: ` ${row.summary}` }));
    const meta = el('div', { className: 'status-meta' });
    meta.append(el('span', { className: `chip${row.inProgress ? ' tone-progress' : ''}`, textContent: row.status }));
    if (row.priority) meta.append(el('span', { className: 'chip', textContent: row.priority }));
    for (const chip of row.mrs) meta.append(el('span', { className: `chip tone-${chip.tone}`, textContent: chip.label, title: chip.title }));
    if (row.when) meta.append(el('span', { className: 'status-when', textContent: row.when }));
    main.append(title, meta);
    const actions = el('div', { className: 'status-actions' });
    const go = cy('cy-button', { textContent: row.session ? 'К сессии' : 'Начать', disabled: row.startBlocked !== '', title: row.session ? 'Перейти к открытой сессии задачи' : row.startBlocked || 'Открыть сессию Claude Code по задаче: прочитает её и предложит план' });
    if (!row.session) go.setAttribute('variant', 'primary');
    go.addEventListener('click', () => start('jira', row.key));
    const hint = launch.hints['jira.start'];
    if (!row.session && !row.startBlocked && hint) go.title = hint;
    actions.append(go);
    if (!row.session) actions.append(...ownButtons(launch, 'jira', (label) => start('jira', row.key, undefined, label), row.startBlocked));
    line.append(main, actions);
    item.append(line);
    if (open) item.append(detailsBox(row));
    return item;
  }

  function jiraBlock(section: JiraSection): HTMLElement {
    const out = el('section', { className: 'status-section' });
    out.append(el('h3', { textContent: section.title }));
    if (section.pending) out.append(el('p', { className: 'status-note', textContent: 'Загрузка…' }));
    if (section.error) out.append(el('p', { className: 'status-note error', textContent: section.error }));
    if (section.empty) out.append(el('p', { className: 'status-note', textContent: section.empty }));
    for (const group of section.groups) {
      out.append(el('div', { className: 'status-group', textContent: group.title }));
      for (const row of group.issues) out.append(issueItem(row));
    }
    for (const note of section.notes) out.append(el('p', { className: 'status-note error', textContent: note }));
    return out;
  }

  function mrItem(row: MrRow): HTMLElement {
    const item = el('div', { className: 'status-item' });
    const line = el('div', { className: `status-row${row.attention ? ' attention' : ''}` });
    const main = el('div', { className: 'status-main' });
    const title = el('div', { className: 'status-title' });
    const link = el('button', { className: 'status-link', textContent: row.number, title: 'Открыть в браузере' });
    link.addEventListener('click', () => void run('trackers.status.browse', 'mr', row.key).catch(fail));
    title.append(link, el('span', { textContent: ` ${row.title}` }));
    const meta = el('div', { className: 'status-meta' });
    meta.append(el('span', { className: `chip tone-${row.pipeline.tone}`, textContent: row.pipeline.text }));
    if (row.approvals) meta.append(el('span', { className: 'chip', textContent: row.approvals }));
    if (row.draft) meta.append(el('span', { className: 'chip', textContent: 'черновик' }));
    for (const reason of row.reasons) meta.append(el('span', { className: 'chip tone-attention', textContent: reason }));
    meta.append(el('span', { className: 'status-when', textContent: row.where }));
    main.append(title, meta);
    const actions = el('div', { className: 'status-actions' });
    for (const action of row.actions) {
      const button = cy('cy-button', { textContent: action.label });
      if (action.primary) button.setAttribute('variant', 'primary');
      button.addEventListener('click', () => start('mr', row.key, action.intent));
      const hint = launch.hints[`mr.${action.intent}`];
      if (action.label !== 'К сессии' && hint) button.title = hint;
      actions.append(button);
    }
    // Пока по MR открыта сессия, вместо кнопок запуска только «К сессии» (FR-12013).
    if (!row.actions.some((a) => a.label === 'К сессии')) actions.append(...ownButtons(launch, 'mr', (label) => start('mr', row.key, undefined, label)));
    line.append(main, actions);
    item.append(line);
    return item;
  }

  function mrBlock(section: MrSection): HTMLElement {
    const out = el('section', { className: 'status-section' });
    out.append(el('h3', { textContent: section.title }));
    if (section.empty) out.append(el('p', { className: 'status-note', textContent: section.empty }));
    for (const row of section.rows) out.append(mrItem(row));
    return out;
  }

  function render(): void {
    if (disposed || !card) return;
    const scroll = body?.scrollTop ?? 0;
    const head = el('header', { className: 'card-head' });
    const title = el('div', { className: 'card-title' });
    const dot = el('span', { className: 'status-dot' });
    dot.dataset.level = card.level;
    title.append(dot, el('span', { textContent: card.project }));
    const reload = cy('cy-button', { textContent: reloadLabel(card.loading), disabled: card.loading });
    reload.addEventListener('click', reloadCard);
    head.append(title, el('span', { className: 'card-spacer' }), el('span', { className: 'card-time', textContent: card.updated }), reload);
    const content = el('div', { className: 'card-body' });
    if (card.pending) content.append(el('p', { className: 'status-note', textContent: 'Загрузка…' }));
    if (card.summary) content.append(el('p', { className: `status-summary level-${card.level}`, textContent: card.summary }));
    for (const note of card.notes) content.append(el('p', { className: `status-note${note.error ? ' error' : ''}`, textContent: note.text }));
    for (const section of card.sections) content.append(section.kind === 'jira' ? jiraBlock(section) : mrBlock(section));
    if (failure) content.append(el('p', { className: 'status-note error', textContent: failure }));
    box.replaceChildren(head, content);
    body = content;
    content.scrollTop = scroll;
  }

  /** Растёт с каждой новой карточкой: запоздавший ответ команды свежую не затирает. */
  let version = 0;
  const fetchCard = (): void => {
    const mine = ++version;
    void run('trackers.status.card').then((state) => {
      const next = (state as CardState | undefined)?.card;
      if (disposed || mine !== version || !next) return;
      card = next;
      restore();
      render();
    }, fail);
  };
  const subscription = ctx.channel.onMessage((message) => {
    const m = message as ToCardView | { type: 'launch' } | undefined;
    if (m?.type === 'launch') return loadLaunch();
    if (m?.type !== 'card') return;
    if (!m.card) return fetchCard();
    version++;
    card = m.card;
    restore();
    render();
  });
  // Escape принадлежит виду (`escape: 'view'`): закрывает окно; клик вне карточки - тоже.
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') close();
  };
  const onOutside = (event: MouseEvent): void => {
    if (event.target === root || event.target === document.body || event.target === document.documentElement) close();
  };
  document.addEventListener('keydown', onKey);
  document.addEventListener('click', onOutside);
  restore();
  render();
  loadLaunch();
  // Выборка могла кончиться между открытием окна и подпиской - то сообщение никто не получил, поэтому состояние спрашивается заново.
  fetchCard();
  box.focus({ preventScroll: true });
  return {
    dispose() {
      disposed = true;
      subscription.dispose();
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('click', onOutside);
    },
  };
}
