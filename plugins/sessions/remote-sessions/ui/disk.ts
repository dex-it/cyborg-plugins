import type { Disposable, UiContext } from '@cyborg-harness/contracts';
import { diskRows, diskSummary, purgeCalls, purgePlan, purgeReport } from '../disk-model.ts';
import type { HostsOpen } from '../dialogs.ts';
import type { HostDisk, PurgeResult } from '../host-disk.ts';
import { cy, el } from './dom.ts';

// Вкладка «Место» окна «Хосты» (src/renderer/app.ts и host-disk.ts ai-cyborg, `hosts-disk`): хост проекта, сводка по свободному месту, таблица сессий хоста с флажками, удаление отмеченных.
// Работающая сессия флажка не имеет (её закрывают вкладкой); клоны с незапушенной работой удаляются только вторым подтверждением. Расчёт и удаление - у главной части
// (`remote-sessions.disk`, `remote-sessions.purge`), вид рисует ответ и отбрасывает устаревший (смена хоста во время замера).

const HEAD = ['', 'Сессия', 'Состояние', 'Ветка', 'Размер', 'Активность', 'Незапушенная работа'];

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Заполняет панель вкладки; кнопка «Закрыть» и стили - у окна (ui/hosts.ts). Без хостов у проекта - только объяснение, без обращений к хостам. */
export function mountDisk(root: HTMLElement, ctx: UiContext): Disposable {
  const data = ctx.modal?.data as HostsOpen | undefined;
  const projectId = data?.projectId ?? '';
  const hosts = data?.hosts ?? [];
  let disposed = false;
  let disk: HostDisk | null = null;
  let version = 0;
  const checked = new Set<string>();

  if (hosts.length === 0) {
    root.append(el('p', { id: 'no-hosts', className: 'hint', textContent: 'У выбранного проекта нет хостов: добавьте их в «Свойства проекта…».' }));
    return { dispose: () => root.replaceChildren() };
  }

  const warning = el('p', { id: 'warning', className: 'problem', hidden: !data?.warning, textContent: data?.warning ?? '' });
  warning.setAttribute('role', 'alert');
  const select = el('select', { id: 'host' });
  select.setAttribute('aria-label', 'Хост');
  for (const host of hosts) select.append(el('option', { value: host, textContent: host }));
  select.value = data?.host !== undefined && hosts.includes(data.host) ? data.host : (hosts[0] ?? '');
  const refresh = cy('cy-button', { id: 'refresh', textContent: 'Обновить' });
  const picker = el('div', { className: 'row' });
  picker.append(select, refresh);
  const summary = el('p', { id: 'summary', className: 'hint' });
  const body = el('tbody', { id: 'rows' });
  const head = el('tr');
  for (const text of HEAD) head.append(el('th', { textContent: text }));
  const thead = el('thead');
  thead.append(head);
  const table = el('table', { id: 'table' });
  table.append(thead, body);
  const box = el('div', { className: 'table-box' });
  box.append(table);
  const hint = el('p', { className: 'hint', textContent: 'Работающие сессии закрываются крестиком вкладки. Клоны с незапушенной работой удаляются только после второго подтверждения.' });
  const error = el('p', { id: 'error', className: 'problem', hidden: true });
  error.setAttribute('role', 'alert');
  const purge = cy('cy-button', { id: 'purge', textContent: 'Удалить отмеченные', disabled: true });
  purge.setAttribute('variant', 'primary');
  const actions = el('div', { className: 'actions' });
  actions.append(purge);
  root.append(warning, picker, summary, box, hint, error, actions);

  const showError = (text: string): void => {
    error.textContent = text;
    error.hidden = text === '';
  };

  const render = (): void => {
    const rows = disk ? diskRows(disk, Date.now()) : [];
    const trs = rows.map((row) => {
      const tr = el('tr', { id: `row-${row.sid}` });
      const cell = el('td');
      const box = el('input', { type: 'checkbox', disabled: !row.selectable, checked: checked.has(row.sid) });
      box.setAttribute('aria-label', `Отметить сессию ${row.title}`);
      box.addEventListener('change', () => {
        if (box.checked) checked.add(row.sid);
        else checked.delete(row.sid);
        purge.disabled = checked.size === 0;
      });
      cell.append(box);
      tr.append(cell, ...[row.title, row.state, row.branch, row.size, row.active, row.dirty].map((text) => el('td', { textContent: text })));
      return tr;
    });
    body.replaceChildren(...trs);
    if (disk && rows.length === 0) {
      const empty = el('td', { className: 'hint', textContent: 'Сессий на хосте нет.', colSpan: HEAD.length });
      const tr = el('tr', { id: 'empty' });
      tr.append(empty);
      body.append(tr);
    }
    purge.disabled = checked.size === 0;
  };

  async function load(): Promise<void> {
    const host = select.value;
    if (host === '') return;
    const mine = ++version;
    disk = null;
    checked.clear();
    showError('');
    summary.textContent = `Считается место на ${host}…`;
    refresh.disabled = true;
    render();
    try {
      const reply = (await ctx.commands.run('remote-sessions.disk', projectId, host)) as HostDisk;
      if (disposed || mine !== version) return;
      disk = reply;
      summary.textContent = diskSummary(reply);
    } catch (e) {
      if (disposed || mine !== version) return;
      summary.textContent = '';
      showError(messageOf(e));
    } finally {
      if (!disposed && mine === version) {
        refresh.disabled = false;
        render();
      }
    }
  }

  async function ask(title: string, message: string, yes: string): Promise<boolean> {
    const answer = await ctx.dialogs.show({ kind: 'ask', title, message, buttons: [{ id: 'yes', label: yes }, { id: 'no', label: 'Отмена' }] });
    return answer === 'yes';
  }

  async function removeChecked(): Promise<void> {
    const current = disk;
    if (!current) return;
    const plan = purgePlan(current, checked);
    if (plan.sids.length === 0) return;
    if (!(await ask('Удалить сессии', `Удалить отмеченные сессии (${String(plan.sids.length)}) на ${current.host} вместе с клонами? Разговор спящей сессии тоже пропадёт.`, 'Удалить'))) return;
    const force = plan.dirty.length > 0 && (await ask('Незапушенная работа', `В этих клонах есть незапушенная работа:\n\n${plan.dirty.join('\n')}\n\nУдалить и их? «Отмена» - оставить их на хосте.`, 'Удалить и их'));
    purge.disabled = true;
    try {
      const results: PurgeResult[] = [];
      for (const call of purgeCalls(plan, force)) results.push(...((await ctx.commands.run('remote-sessions.purge', projectId, current.host, call.sids, call.force)) as PurgeResult[]));
      const report = purgeReport(results);
      await load();
      showError(report);
    } catch (e) {
      showError(messageOf(e));
      purge.disabled = false;
    }
  }

  select.addEventListener('change', () => void load());
  refresh.addEventListener('click', () => void load());
  purge.addEventListener('click', () => void removeChecked());
  render();
  void load();

  return {
    dispose: () => {
      disposed = true;
      root.replaceChildren();
    },
  };
}
