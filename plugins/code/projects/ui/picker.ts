import type { SettingsChoices, SettingsPicker } from '@cyborg-harness/contracts';

// Поле `list` с `picker` в форме свойств (FR-11012, `cyborg.project-settings` 1.2): выбранное метками с «×», подсказки, поиск и список с флажками.
// Варианты отдаёт поставщик секции, запрашиваются не больше раза за открытие формы и только когда поле показано. Значение можно ввести и вручную (Enter в поиске).
// Перенесено из src/renderer/sources.ts ai-cyborg; тексты источника приходят от поставщика.

/** Сколько вариантов рисуется: остальные находятся поиском. */
const SHOWN = 200;

export interface PickerInput {
  readonly id: string;
  readonly label: string;
  readonly options: SettingsPicker;
  readonly value: readonly string[];
  load(): Promise<SettingsChoices | null>;
}

export interface Picker {
  readonly node: HTMLElement;
  read(): string[];
  show(visible: boolean): void;
}

type Field = HTMLElement & { value: string; checked: boolean; disabled: boolean };

export function picker(input: PickerInput): Picker {
  const { id, options } = input;
  const el = (tag: string, part = '', text = ''): Field => {
    const node = document.createElement(tag) as Field;
    if (part) node.id = `${id}-${part}`;
    if (text) node.textContent = text;
    return node;
  };
  const hint = (text: string): Field => {
    const node = el('p', '', text);
    node.setAttribute('class', 'picker-hint');
    return node;
  };
  const chip = (text: string, title: string, onClick: () => void): Field => {
    const node = el('cy-button', '', text);
    node.setAttribute('title', title);
    node.addEventListener('click', onClick);
    return node;
  };

  const node = el('div', 'picker');
  const chosenBox = el('div', 'chosen');
  const suggestBox = el('div', 'suggest');
  const search = el('cy-field', 'search');
  search.setAttribute('label', 'Поиск по ключу и названию');
  search.value = '';
  const note = el('p', 'note');
  note.setAttribute('role', 'alert');
  const listBox = el('div', 'options');
  listBox.setAttribute('class', 'picker-options');
  node.append(el('h4', '', input.label), chosenBox, suggestBox, search, note, listBox);

  let chosen = [...input.value];
  let data: SettingsChoices | 'loading' | null = null;

  const full = (): boolean => options.max !== undefined && chosen.length >= options.max;
  const toggle = (value: string): void => {
    if (chosen.includes(value)) chosen = chosen.filter((v) => v !== value);
    else if (!full()) chosen = [...chosen, value];
    note.textContent = '';
    render();
  };

  function renderList(): void {
    listBox.replaceChildren();
    if (data === null || data === 'loading') {
      listBox.append(hint('Загрузка…'));
      return;
    }
    if (data.error !== undefined) {
      listBox.append(hint(`${data.error}. Значение можно ввести вручную.`));
      return;
    }
    const query = search.value.trim().toLowerCase();
    const found = data.options.filter((o) => !query || o.value.toLowerCase().includes(query) || (o.label ?? '').toLowerCase().includes(query));
    for (const option of found.slice(0, SHOWN)) {
      const row = el('label');
      row.setAttribute('class', 'picker-row');
      const box = el('input', `option-${option.value}`);
      box.setAttribute('type', 'checkbox');
      box.checked = chosen.includes(option.value);
      box.disabled = !box.checked && full();
      box.addEventListener('change', () => toggle(option.value));
      row.append(box, el('strong', '', option.value), el('span', '', option.label ?? ''));
      listBox.append(row);
    }
    if (found.length === 0) listBox.append(hint('Ничего не найдено.'));
  }

  function render(): void {
    chosenBox.replaceChildren();
    for (const value of chosen) chosenBox.append(chip(`${value} ×`, 'Убрать', () => toggle(value)));
    if (chosen.length === 0 && options.empty) chosenBox.append(hint(options.empty));
    suggestBox.replaceChildren();
    const offered = typeof data === 'object' && data?.suggestions ? data.suggestions : undefined;
    const fresh = offered?.items.filter((s) => !chosen.includes(s.value)) ?? [];
    suggestBox.hidden = fresh.length === 0;
    if (offered && fresh.length > 0) {
      suggestBox.append(hint(`${offered.title}:`));
      for (const s of fresh) suggestBox.append(chip(s.note === undefined ? s.value : `${s.value} · ${s.note}`, 'Выбрать', () => toggle(s.value)));
    }
    renderList();
  }

  search.addEventListener('input', () => {
    note.textContent = '';
    renderList();
  });
  search.addEventListener('keydown', (event) => {
    if ((event as KeyboardEvent).key !== 'Enter') return;
    const typed = search.value.trim();
    if (typed === '' || (options.pattern !== undefined && !new RegExp(`^(?:${options.pattern})$`).test(typed))) return;
    const value = options.uppercase ? typed.toUpperCase() : typed;
    if (!chosen.includes(value)) {
      // Выбор полон: ввод остаётся в поле, причина названа.
      if (full()) {
        note.textContent = `Выбрано ${options.max} из ${options.max}: больше нельзя, уберите одно значение.`;
        return;
      }
      chosen = [...chosen, value];
    }
    search.value = '';
    note.textContent = '';
    render();
  });

  return {
    node,
    read: () => [...chosen],
    show(visible) {
      node.hidden = !visible;
      if (!visible || data !== null) return;
      data = 'loading';
      render();
      void input.load().then(
        (found) => {
          data = found ?? { options: [], error: 'Список не получен' };
          render();
        },
        (error: unknown) => {
          data = { options: [], error: error instanceof Error ? error.message : String(error) };
          render();
        },
      );
    },
  };
}
