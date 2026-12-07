import type { Disposable, UiContext, UiModule } from '@cyborg-harness/contracts';

// Окно «Паспорт проекта» (ai-cyborg: renderer/passport-dialog.ts, FR-20005). Всё из репозитория и от агента идёт текстом (NFR-20002).
// Окно только передаёт нажатия: проверяет и пишет главная часть (`project-passport.view`, `project-passport.act`).

interface Capability {
  readonly id: string;
  readonly group: string;
  readonly name: string;
  readonly question: string;
  readonly repo: string;
  readonly notNeeded: boolean;
  readonly fileReasons: readonly string[];
  readonly hasApprox: boolean;
  readonly probe: { readonly outcome: 'found' | 'invented' | 'unknown'; readonly answer: string; readonly source: string; readonly confirmed?: boolean } | null;
  readonly reasons: readonly string[];
  readonly gap: boolean;
  readonly semantic: boolean;
  readonly closed: boolean;
}
interface View {
  readonly projectId: string;
  readonly probing: boolean;
  readonly agentUnavailable: string | null;
  readonly probeNote: string | null;
  readonly fixSession: string | null;
  readonly repos: readonly { readonly repo: string; readonly pointerOk: boolean | null }[];
  readonly mainRepo: string | null;
  readonly capabilities: readonly Capability[];
  readonly problems: readonly string[];
}

const GROUPS = [
  ['product', 'Продукт'],
  ['tech', 'Техника'],
  ['work', 'Работа'],
  ['upkeep', 'Актуализация'],
] as const;
const OUTCOME = { found: 'нашёл с источником', invented: 'выдумывает', unknown: 'не знает' } as const;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const shortRepo = (repo: string): string => repo.slice(repo.lastIndexOf('/') + 1) || repo;

type Node = HTMLElement & { disabled: boolean; value: string };

export function mount(root: HTMLElement, ctx: UiContext): Disposable {
  const data = ctx.modal?.data as { projectId?: unknown } | undefined;
  const projectId = typeof data?.projectId === 'string' ? data.projectId : '';

  const el = (tag: string, className = '', text = ''): Node => {
    const node = document.createElement(tag) as Node;
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const button = (id: string, label: string, run: () => void, disabledReason?: string | null): Node => {
    const b = el('cy-button', '', label);
    b.id = id;
    if (disabledReason) {
      b.disabled = true;
      b.title = disabledReason;
    }
    b.addEventListener('click', () => {
      if (!b.disabled) run();
    });
    return b;
  };

  const sheet = el('link');
  sheet.setAttribute('rel', 'stylesheet');
  sheet.setAttribute('href', new URL('./passport.css', import.meta.url).href);
  const note = el('p', 'passport-note');
  note.id = 'note';
  note.hidden = true;
  const error = el('p', 'passport-note');
  error.id = 'error';
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const body = el('div', 'passport');
  body.id = 'body';
  const close = button('close', 'Закрыть', () => void ctx.modal?.close(null));

  const show = (message: string): void => {
    error.textContent = message;
    error.hidden = !message;
  };

  let view: View | undefined;
  let ticket = 0;
  let disposed = false;

  async function request(command: string, ...args: unknown[]): Promise<void> {
    const mine = ++ticket;
    try {
      const next = (await ctx.commands.run(command, ...args)) as View;
      if (mine !== ticket || disposed) return;
      view = next;
      show('');
      render();
    } catch (e) {
      if (mine === ticket && !disposed) show(messageOf(e));
    }
  }
  const refresh = (): Promise<void> => request('project-passport.view', projectId);
  const act = (action: Record<string, unknown>): void => void request('project-passport.act', projectId, action);

  /** Вкладку открывает главная часть; окно закрывается, чтобы сессию было видно. Отказ остаётся в окне. */
  async function start(command: string, ...args: unknown[]): Promise<void> {
    try {
      await ctx.commands.run(command, projectId, ...args);
      if (!disposed) await ctx.modal?.close(null);
    } catch (e) {
      if (!disposed) show(messageOf(e));
    }
  }

  function row(cap: Capability, current: View): Node {
    const several = current.repos.length > 1;
    const key = `${cap.id}:${cap.repo}`;
    const line = el('div', `passport-row${cap.notNeeded ? ' off' : cap.gap ? ' gap' : ''}`);
    line.id = `cap:${key}`;
    const info = el('div', 'passport-info');
    info.append(el('div', 'passport-name', cap.name + (several && cap.group === 'tech' ? ` · ${shortRepo(cap.repo)}` : '')), el('div', 'passport-question', cap.question));
    const state = cap.notNeeded ? 'не нужно' : cap.reasons.length ? cap.reasons.join(', ') : cap.closed ? 'закрыт в сессии' : 'в порядке';
    const stateLine = el('div', 'passport-state', state);
    stateLine.id = `state:${key}`;
    info.append(stateLine);
    if (cap.probe && cap.probe.outcome === 'found' && cap.semantic && !cap.notNeeded) {
      info.append(el('div', 'passport-answer', `Ответ агента: ${cap.probe.answer}`), el('div', 'passport-source', `Источник: ${cap.probe.source}`));
    } else if (cap.probe) {
      info.append(el('div', 'passport-source', `Проба: ${OUTCOME[cap.probe.outcome]}`));
    }
    const actions = el('div', 'passport-actions');
    const on = { capability: cap.id, repo: cap.repo };
    if (cap.gap && !cap.notNeeded) {
      const fix = button(`fix:${key}`, 'Исправить', () => void start('project-passport.fix', cap.id, cap.repo), current.agentUnavailable);
      if (current.fixSession !== null && !current.agentUnavailable) fix.title = 'Перейти к сессии настройки паспорта';
      actions.append(fix);
    }
    if (cap.hasApprox && cap.fileReasons.includes('approx')) actions.append(button(`approx:${key}`, 'Подтвердить черновик', () => act({ op: 'confirmApprox', ...on })));
    if (cap.probe?.outcome === 'found' && cap.semantic && !cap.probe.confirmed && !cap.notNeeded) {
      actions.append(button(`confirm:${key}`, 'Подтвердить', () => act({ op: 'confirmAnswer', ...on })), button(`reject:${key}`, 'Не то', () => act({ op: 'rejectAnswer', ...on })));
    }
    // «Не нужно» - на весь проект и пишется в главный репозиторий: у технических строк остальных репозиториев кнопки нет.
    if (!(cap.group === 'tech' && cap.repo !== current.mainRepo && several)) {
      const needMain = current.mainRepo ? null : 'Отметьте главный репозиторий';
      actions.append(
        cap.notNeeded
          ? button(`needed:${key}`, 'Нужно', () => act({ op: 'needed', capability: cap.id }), needMain)
          : button(`not-needed:${key}`, 'Не нужно', () => act({ op: 'notNeeded', capability: cap.id }), needMain),
      );
    }
    line.append(info, actions);
    return line;
  }

  function render(): void {
    const current = view;
    body.replaceChildren();
    if (!current) return;
    const notes = [...current.problems, ...(current.probeNote ? [current.probeNote] : []), ...(current.agentUnavailable ? [current.agentUnavailable] : [])];
    note.textContent = notes.join(' ');
    note.hidden = notes.length === 0;
    const head = el('div', 'passport-head');
    if (current.repos.length > 1) {
      const label = el('label', '', 'Главный репозиторий: ');
      const select = el('select');
      select.id = 'main';
      select.setAttribute('aria-label', 'Главный репозиторий');
      const option = (value: string, text: string): Node => {
        const o = el('option', '', text);
        o.value = value;
        return o;
      };
      if (!current.mainRepo) select.append(option('', 'не отмечен'));
      for (const r of current.repos) select.append(option(r.repo, shortRepo(r.repo) + (r.pointerOk === false ? ' · нет указателя на главный' : '')));
      select.value = current.mainRepo ?? '';
      select.addEventListener('change', () => {
        if (select.value) act({ op: 'setMain', repo: select.value });
      });
      label.append(select);
      head.append(label);
      if (!current.mainRepo) {
        const need = el('span', 'passport-need', 'Отметьте главный репозиторий');
        need.id = 'need-main';
        head.append(need);
      }
    }
    const probeOff = current.probing ? 'Проба идёт…' : (current.agentUnavailable ?? (current.mainRepo ? null : 'Отметьте главный репозиторий'));
    const probe = button('probe', current.probing ? 'Проба идёт…' : 'Проверить агентом', () => void start('project-passport.probe'), probeOff);
    probe.setAttribute('variant', 'primary');
    head.append(probe);
    body.append(head);
    for (const [group, title] of GROUPS) {
      const section = el('section', 'passport-group');
      section.append(el('h3', '', title));
      for (const cap of current.capabilities.filter((c) => c.group === group)) section.append(row(cap, current));
      body.append(section);
    }
  }

  // Перемена проекта: окно открыто - проверка заново. Своё действие ответит само.
  const channel = ctx.channel.onMessage((message) => {
    if ((message as { changed?: unknown } | null)?.changed === projectId) void refresh();
  });
  root.append(sheet, note, error, body, close);
  void refresh();
  return {
    dispose: () => {
      disposed = true;
      channel.dispose();
      root.replaceChildren();
    },
  };
}

mount satisfies UiModule<HTMLElement>['mount'];
