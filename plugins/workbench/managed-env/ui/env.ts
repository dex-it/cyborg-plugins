// Окно «Окружение»: порт src/renderer/env-dialog.ts ai-cyborg (0406ec7). Переменные, кандидаты (значение либо выражение) и три состояния; все изменения идут командами главной части.
// Значения выражений вид получает только по кнопке показа и держит до закрытия окна; в `ctx.state` и журнал они не попадают.
import type { Disposable, UiContext } from '@cyborg-harness/contracts';
import { MAX_CANDIDATES, candidateLabel, commandHint, defsOf, matchNames, revealStamp, stateLabel, type Candidate, type EnvVarView, type EnvView } from '../env-vars.ts';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

const button = (label: string, onClick: () => void, className = ''): HTMLButtonElement => {
  const b = el('button', className, label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
};

const toggle = (label: string, on: boolean, onClick: () => void): HTMLButtonElement => {
  const b = button(label, onClick, on ? 'active' : '');
  b.setAttribute('aria-pressed', String(on));
  return b;
};

const TRASH = { path: 'M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5M7 7v4M9 7v4' };
const EYE = { path: 'M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8zM6 8a2 2 0 1 0 4 0a2 2 0 1 0-4 0' };

/** Кнопка-значок: подпись в aria-label и подсказке; значок - символ либо контур svg. */
const icon = (glyph: string | { path: string }, label: string, onClick: () => void): HTMLButtonElement => {
  const b = button(typeof glyph === 'string' ? glyph : '', onClick, 'env-icon');
  if (typeof glyph !== 'string') {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', glyph.path);
    svg.append(path);
    b.append(svg);
  }
  b.setAttribute('aria-label', label);
  b.title = label;
  return b;
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Ответ `managed-env.prelaunch-view`. */
interface PrelaunchView {
  project: { id: string; name: string } | null;
  command: string;
  /** Пусто - кнопки direnv нет. */
  direnv: string;
  problem?: string;
}

/** Блок «Команда перед запуском Claude» выбранного проекта (FR-21018): без проекта блока нет. */
function prelaunchBlock(call: <T>(name: string, ...args: unknown[]) => Promise<T>, showError: (text: string) => void, disposed: () => boolean): { node: HTMLElement; load(): Promise<void> } {
  const node = el('section', 'env-prelaunch');
  node.id = 'env-prelaunch';
  node.hidden = true;
  const title = el('strong');
  title.id = 'env-prelaunch-title';
  const command = el('textarea');
  command.id = 'env-prelaunch-command';
  command.rows = 2;
  command.spellcheck = false;
  command.autocomplete = 'off';
  command.placeholder = '. ~/.config/provider.env';
  const hint = el('p', 'hint', 'Выполняется в каталоге сессии, её переменные сильнее заданных выше. Действует на локальные сессии проекта при запуске, продолжении и перезапуске; пусто - ничего не выполняется.');
  hint.id = 'env-prelaunch-hint';
  for (const [name, value] of [['aria-labelledby', title.id], ['aria-describedby', hint.id]] as const) command.setAttribute(name, value);
  node.setAttribute('aria-labelledby', title.id);
  /** Проект, чья команда в поле, и её сохранённый текст; null - проект не выбран. */
  let of: { project: string; saved: string; direnv: string } | null = null;

  const save = async (): Promise<void> => {
    const current = of;
    const value = command.value;
    if (!current || value === current.saved) return;
    const before = current.saved;
    current.saved = value;
    try {
      await call('prelaunch-save', current.project, value);
      showError('');
    } catch (e) {
      current.saved = before;
      showError(messageOf(e));
    }
  };
  // Кнопка подставляет команду только в пустое поле: свою она не затирает.
  const direnv = button('direnv', () => {
    command.value = of?.direnv ?? '';
    sync();
    void save();
  }, 'env-small');
  direnv.id = 'env-prelaunch-direnv';
  direnv.title = 'Подставить команду, которая загружает .envrc каталога сессии';
  const sync = (): void => {
    direnv.hidden = !of?.direnv || !!command.value.trim();
  };
  command.addEventListener('input', () => {
    sync();
    // Окно закрывают и мимо поля (Escape): главная часть сохранит правку после закрытия.
    if (of) void call('prelaunch-draft', of.project, ...(command.value === of.saved ? [] : [command.value])).catch(() => undefined);
  });
  command.addEventListener('change', () => void save());
  const head = el('div', 'env-head');
  head.append(title, el('span', 'spacer'), direnv);
  node.append(head, command, hint);

  return {
    node,
    async load() {
      const view = await call<PrelaunchView>('prelaunch-view');
      if (disposed() || !view.project) return;
      of = { project: view.project.id, saved: view.command, direnv: view.direnv };
      title.textContent = `Команда перед запуском Claude · ${view.project.name}`;
      command.value = view.command;
      if (view.problem) showError(view.problem);
      node.hidden = false;
      sync();
    },
  };
}

export function mount(root: HTMLElement, ctx: UiContext): Disposable {
  const call = <T>(name: string, ...args: unknown[]): Promise<T> => ctx.commands.run(`managed-env.${name}`, ...args) as Promise<T>;
  let disposed = false;
  let view: EnvView = { vars: [], problems: [], starting: false };
  /** Имена унаследованного окружения - подсказка поля нового имени. */
  let inheritedNames: string[] = [];
  let shownNames: string[] = [];
  let activeName = -1;
  /** Раскрытые значения: до закрытия окна; запись верна, пока состояние переменной то же. */
  const revealed = new Map<string, { value: string; stamp: string }>();
  /** Вывод ошибки, раскрытый кнопкой: держится, пока у переменной та же неудача. */
  const outputs = new Map<string, string>();
  /** Карточки с раскрытой строкой «+ значение»: переживают перерисовку, сворачиваются добавлением или Escape. */
  const adding = new Set<string>();

  const sheet = el('link');
  sheet.rel = 'stylesheet';
  sheet.href = new URL('./env.css', import.meta.url).href;
  const intro = el('p', 'hint', 'Переменные всех процессов Cyborg: сессии, терминал, git, gh, glab, ssh. Команды вычисляются при выборе и при запуске, их значения не пишутся на диск.');
  const error = el('p', 'problem');
  error.id = 'env-error';
  error.hidden = true;
  error.setAttribute('role', 'alert');
  const body = el('div', 'env-body');
  body.id = 'env-body';
  const nameInput = el('input');
  nameInput.id = 'env-new-name';
  nameInput.type = 'text';
  nameInput.spellcheck = false;
  nameInput.autocomplete = 'off';
  nameInput.placeholder = 'ИМЯ_ПЕРЕМЕННОЙ';
  for (const [name, value] of [['role', 'combobox'], ['aria-autocomplete', 'list'], ['aria-controls', 'env-names'], ['aria-expanded', 'false'], ['aria-label', 'Имя переменной']] as const) nameInput.setAttribute(name, value);
  // Свой список, а не datalist: его всплывающее окно в Electron на Linux не прокручивается.
  const names = el('div', 'env-suggest');
  names.id = 'env-names';
  names.hidden = true;
  names.setAttribute('role', 'listbox');
  names.setAttribute('aria-label', 'Унаследованные переменные');
  const field = el('div', 'env-name-field');
  field.append(names, nameInput);
  const add = button('Добавить', () => void addVar());
  add.id = 'env-add';
  add.title = 'Добавить переменную';
  const unsetButton = button('Снять', () => void unsetNew());
  unsetButton.id = 'env-unset-new';
  unsetButton.title = 'Снять унаследованную переменную';
  const adder = el('div', 'env-new');
  adder.append(field, add, unsetButton);
  const closeWindow = (): void => void ctx.modal?.close().catch(() => undefined);
  const close = button('Закрыть', closeWindow);
  close.id = 'env-close';
  const actions = el('div', 'actions');
  actions.append(close);
  const block = prelaunchBlock(call, (text) => showError(text), () => disposed);
  const page = el('div', 'dialog');
  page.append(intro, error, body, adder, block.node, actions);
  root.append(sheet, page);

  const showError = (text: string): void => {
    error.textContent = text;
    error.hidden = !text;
  };

  const hideSuggest = (): void => {
    names.hidden = true;
    activeName = -1;
    nameInput.setAttribute('aria-expanded', 'false');
    nameInput.removeAttribute('aria-activedescendant');
  };

  const pickName = (name: string): void => {
    nameInput.value = name;
    hideSuggest();
  };

  const suggest = (): void => {
    const defined = new Set(view.vars.map((v) => v.name));
    shownNames = matchNames(inheritedNames.filter((name) => !defined.has(name)), nameInput.value);
    activeName = -1;
    names.replaceChildren(
      ...shownNames.map((name, i) => {
        const item = el('div', 'env-suggest-item', name);
        item.id = `env-name-${i}`;
        item.setAttribute('role', 'option');
        item.addEventListener('click', () => pickName(name));
        return item;
      }),
    );
    if (shownNames.length === 0 || (shownNames.length === 1 && shownNames[0] === nameInput.value)) return hideSuggest();
    names.hidden = false;
    nameInput.setAttribute('aria-expanded', 'true');
  };

  const suggestKey = (e: KeyboardEvent): void => {
    if (names.hidden) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        suggest();
      }
      return;
    }
    const count = shownNames.length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      activeName = e.key === 'ArrowDown' ? (activeName + 1) % count : (activeName - 1 + count) % count;
      const items = [...names.children] as HTMLElement[];
      items.forEach((item, i) => item.classList.toggle('active', i === activeName));
      items[activeName]?.scrollIntoView({ block: 'nearest' });
      nameInput.setAttribute('aria-activedescendant', `env-name-${activeName}`);
    } else if (e.key === 'Enter' && activeName >= 0) {
      e.preventDefault();
      pickName(shownNames[activeName] ?? '');
    } else if (e.key === 'Escape') {
      // Escape закрывает список, а не окно «Окружение».
      e.preventDefault();
      e.stopPropagation();
      hideSuggest();
    }
  };

  nameInput.addEventListener('input', () => suggest());
  nameInput.addEventListener('blur', () => hideSuggest());
  nameInput.addEventListener('keydown', (e) => suggestKey(e as KeyboardEvent));
  // Нажатие в списке не уводит фокус из поля: иначе blur спрячет список до клика.
  names.addEventListener('mousedown', (e) => e.preventDefault());

  const update = (next: EnvView): void => {
    if (disposed) return;
    view = next;
    render();
  };

  const refresh = async (): Promise<void> => update(await call<EnvView>('view'));

  const run = async (action: () => Promise<unknown>): Promise<void> => {
    try {
      await action();
      showError('');
    } catch (e) {
      showError(messageOf(e));
    }
    await refresh().catch((e: unknown) => showError(messageOf(e)));
  };

  const save = (mutate: (defs: ReturnType<typeof defsOf>) => void): Promise<void> => {
    const defs = defsOf(view);
    mutate(defs);
    return run(() => call('save', defs));
  };

  async function addVar(): Promise<void> {
    const name = nameInput.value.trim();
    if (!name) return;
    await save((defs) => defs.push({ name, candidates: [] }));
    if (!error.textContent) nameInput.value = '';
  }

  async function unsetNew(): Promise<void> {
    const name = nameInput.value.trim();
    if (!name) return;
    await run(() => call('unset', name));
    if (!error.textContent) nameInput.value = '';
  }

  const select = async (name: string, id: string): Promise<void> => {
    revealed.delete(name);
    outputs.delete(name);
    await run(() => call('select', name, id));
  };

  const showOutput = async (name: string): Promise<void> => {
    const output = await call<string | null>('failure-output', name).catch(() => null);
    if (output !== null) outputs.set(name, output);
    render();
  };

  const reveal = async (name: string): Promise<void> => {
    const value = await call<string | null>('reveal', name).catch(() => null);
    const v = view.vars.find((x) => x.name === name);
    if (v) revealed.set(name, { value: value ?? 'не задана', stamp: revealStamp(v) });
    render();
  };

  function render(): void {
    if (disposed) return;
    const problems = view.problems.map((p) => el('div', 'problem', p));
    const cards = view.vars.map((v) => card(v));
    body.replaceChildren(...problems, ...(cards.length ? cards : [el('p', 'hint', 'Переменных нет. Добавьте имя ниже или снимите унаследованную.')]));
  }

  function card(v: EnvVarView): HTMLElement {
    const section = el('section', 'env-var');
    section.dataset.name = v.name;
    const head = el('div', 'env-head');
    head.append(el('strong', '', v.name), el('span', 'env-state', stateLabel(v)), el('span', 'spacer'));
    if (v.status.kind === 'evaluating') head.append(button('Отменить вычисление', () => void run(() => call('cancel', v.name)), 'env-small'));
    const seg = el('div', 'env-seg');
    seg.append(
      toggle('Не трогать', v.choice.kind === 'untouched', () => void run(() => call('untouch', v.name))),
      toggle('Снять', v.choice.kind === 'unset', () => void run(() => call('unset', v.name))),
    );
    head.append(seg, icon(TRASH, 'Удалить переменную', () => void run(() => call('remove', v.name))));
    section.append(head);
    for (const note of v.notes) section.append(el('div', 'hint', note));
    if (v.status.kind === 'failed' && v.status.output) {
      const output = outputs.get(v.name);
      section.append(output === undefined ? button('Показать вывод команды', () => void showOutput(v.name), 'env-plus') : el('pre', 'env-stderr', output));
    } else outputs.delete(v.name);
    const chosen = v.choice.kind === 'selected' ? v.choice.candidate : undefined;
    const known = (id: string | undefined): string | undefined => v.candidates.find((c) => c.id === id)?.id;
    // Пока идёт вычисление, отмечен вычисляемый кандидат: ↻ относится к нему, а не к прежнему выбору.
    const current = (v.status.kind === 'evaluating' ? known(v.status.candidate) : undefined) ?? known(chosen);
    const shown = revealed.get(v.name);
    for (const c of v.candidates) {
      section.append(candidate(v, c, c.id === current));
      const hint = c.kind === 'expr' ? commandHint(c.command) : null;
      if (hint) section.append(el('div', 'hint env-command-hint', hint));
      if (c.id === chosen && shown && shown.stamp === revealStamp(v)) section.append(el('pre', 'env-value', shown.value));
    }
    if (v.candidates.length < MAX_CANDIDATES) section.append(adding.has(v.name) ? newCandidate(v) : button('+ значение', () => openAdder(v.name), 'env-plus'));
    return section;
  }

  /** Кандидат строкой: отметка выбирает его (выражение вычисляется), текст правится на месте; у отмеченного выражения - ↻ и показ значения. */
  function candidate(v: EnvVarView, c: Candidate, current: boolean): HTMLElement {
    const row = el('div', current ? 'env-candidate selected' : 'env-candidate');
    const radio = el('input');
    radio.type = 'radio';
    radio.name = `env-${v.name}`;
    radio.checked = current;
    radio.setAttribute('aria-label', `Выбрать ${candidateLabel(c)}`);
    radio.addEventListener('change', () => void select(v.name, c.id));
    const input = el('input', 'env-text');
    input.type = 'text';
    input.spellcheck = false;
    input.autocomplete = 'off';
    input.value = c.kind === 'literal' ? c.value : c.command;
    input.setAttribute('aria-label', c.kind === 'literal' ? `Значение ${v.name}` : `Команда ${v.name}`);
    input.addEventListener('change', () => {
      void save((defs) => {
        const def = defs.find((d) => d.name === v.name);
        const i = def?.candidates.findIndex((x) => x.id === c.id) ?? -1;
        if (def && i >= 0) def.candidates[i] = c.kind === 'literal' ? { ...c, value: input.value } : { ...c, command: input.value };
      });
    });
    row.append(radio);
    if (c.kind === 'expr') row.append(el('span', 'env-tag', 'sh'));
    row.append(input);
    if (current && c.kind === 'expr') {
      row.append(icon('↻', 'Вычислить заново', () => void select(v.name, c.id)));
      if (v.choice.kind === 'selected' && v.choice.candidate === c.id && !v.unapplied && v.status.kind !== 'evaluating') row.append(icon(EYE, 'Показать значение', () => void reveal(v.name)));
    }
    row.append(
      icon('×', 'Убрать кандидата', () => void save((defs) => {
        const def = defs.find((d) => d.name === v.name);
        if (def) def.candidates = def.candidates.filter((x) => x.id !== c.id);
      })),
    );
    return row;
  }

  function openAdder(name: string): void {
    adding.add(name);
    render();
    body.querySelector<HTMLInputElement>(`.env-var[data-name="${name}"] .env-add input`)?.focus();
  }

  function newCandidate(v: EnvVarView): HTMLElement {
    const row = el('div', 'env-add');
    const kind = el('select');
    kind.setAttribute('aria-label', 'Вид кандидата');
    for (const [value, label] of [['literal', 'текст'], ['expr', 'команда']] as const) {
      const option = el('option', '', label);
      option.value = value;
      kind.append(option);
    }
    kind.value = 'literal';
    const text = el('input');
    text.type = 'text';
    text.spellcheck = false;
    const label = (): void => {
      text.placeholder = kind.value === 'expr' ? 'команда, её вывод станет значением: pass show …' : 'новое значение';
      text.setAttribute('aria-label', kind.value === 'expr' ? `Новая команда ${v.name}` : `Новое значение ${v.name}`);
    };
    label();
    kind.addEventListener('change', label);
    const push = (): void => {
      if (!text.value.trim() && kind.value === 'expr') return;
      adding.delete(v.name);
      void save((defs) => {
        const def = defs.find((d) => d.name === v.name);
        const id = crypto.randomUUID().slice(0, 8);
        if (def) def.candidates.push(kind.value === 'literal' ? { id, kind: 'literal', value: text.value } : { id, kind: 'expr', command: text.value });
      });
    };
    text.addEventListener('keydown', (event) => {
      const e = event as KeyboardEvent;
      if (e.key === 'Enter') {
        e.preventDefault();
        push();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        adding.delete(v.name);
        render();
      }
    });
    const plus = button('+', push, 'env-small');
    plus.setAttribute('aria-label', 'Добавить значение');
    row.append(kind, text, plus);
    return row;
  }

  // Окно открыто с `escape: 'view'`: Escape приходит виду; список имён и строка «+ значение» гасят своё событие сами.
  // Фокус снимается до закрытия: `change` сохраняет набранное в поле, как при закрытии `<dialog>` в ai-cyborg.
  const onKey = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
    e.preventDefault();
    (document.activeElement as HTMLElement | null)?.blur();
    closeWindow();
  };
  document.addEventListener('keydown', onKey);

  // Главная часть сообщает об изменении без данных: состояние вид читает командой.
  const listener = ctx.channel.onMessage(() => void refresh().catch((e: unknown) => showError(messageOf(e))));
  void (async () => {
    try {
      inheritedNames = await call<string[]>('names').catch(() => []);
      await refresh();
      await block.load();
    } catch (e) {
      showError(messageOf(e));
    }
  })();

  return {
    dispose: () => {
      disposed = true;
      document.removeEventListener('keydown', onKey);
      listener.dispose();
      revealed.clear();
      outputs.clear();
      root.replaceChildren();
    },
  };
}
