import type { Disposable, UiContext } from '@cyborg-harness/contracts';
import type { MirrorPreview } from '../mirror.ts';
import { cy, el } from './dom.ts';

// Окно «Настройка Claude на хостах» (FR-17017, зеркало `claude-config.ts` ai-cyborg): что уйдёт на хост до первого включения. Файлы ~/.claude, плагины и маркетплейсы - списком,
// серверы MCP (без env и headers) и переменные env - с флажками, по умолчанию ничего не отмечено. Включение (`remote-sessions.mirror.set`) принимает только подпись списка,
// который окно показало: если ~/.claude изменился, окно просит открыть его заново.

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КиБ`;
  return `${(bytes / 1024 / 1024).toFixed(1)} МиБ`;
}

export function mount(root: HTMLElement, ctx: UiContext): Disposable {
  let disposed = false;
  let preview: MirrorPreview | null = null;
  const sheet = el('link', { rel: 'stylesheet', href: new URL('./dialogs.css', import.meta.url).href });
  const intro = el('p', {
    className: 'hint',
    textContent:
      'Выключено, пока вы не включите. Включённое зеркало кладёт на SSH-хосты проекта часть вашей настройки Claude: перечисленные ниже файлы ~/.claude, чтобы агент на хосте работал с теми же правилами, хуками и навыками. Не уходят: вход Claude (.credentials.json), история и память проектов, токены и env серверов MCP. Файл хоста с тем же именем сохраняется рядом как .cyborg-orig; при выключении отправленные файлы снимаются с хоста.',
  });
  const state = el('p', { id: 'state', className: 'hint' });
  const summary = el('p', { id: 'summary' });
  const body = el('tbody', { id: 'files' });
  const head = el('tr');
  for (const text of ['Файл', 'Размер']) head.append(el('th', { textContent: text }));
  const thead = el('thead');
  thead.append(head);
  const table = el('table');
  table.append(thead, body);
  const box = el('div', { className: 'table-box' });
  box.append(table);
  const plugins = el('p', { id: 'plugins', className: 'hint' });
  const skipped = el('p', { id: 'skipped', className: 'hint' });
  const optional = el('div', { id: 'optional', className: 'dialog' });
  const problem = el('p', { id: 'error', className: 'problem', hidden: true });
  problem.setAttribute('role', 'alert');
  const off = cy('cy-button', { id: 'off', textContent: 'Не отправлять' });
  const close = cy('cy-button', { id: 'close', textContent: 'Закрыть' });
  const on = cy('cy-button', { id: 'on', textContent: 'Включить', disabled: true });
  on.setAttribute('variant', 'primary');
  const actions = el('div', { className: 'row' });
  actions.append(off, el('span', { className: 'spacer' }), close, on);
  const page = el('div', { className: 'dialog' });
  page.append(intro, state, summary, box, plugins, skipped, optional, problem, actions);
  root.append(sheet, page);

  const checks = new Map<string, HTMLInputElement>();

  const showError = (text: string): void => {
    problem.textContent = text;
    problem.hidden = text === '';
  };

  const row = (key: string, label: string, selected: boolean): HTMLElement => {
    const line = el('label', { className: 'row' });
    const input = el('input', { type: 'checkbox', checked: selected, id: key });
    checks.set(key, input);
    line.append(input, el('span', { textContent: label }));
    return line;
  };

  const render = (p: MirrorPreview): void => {
    preview = p;
    state.textContent = p.enabled ? 'Сейчас: включено.' : 'Сейчас: выключено, на хосты ничего не уходит.';
    summary.textContent = `Файлов: ${String(p.files.length)}, всего ${formatSize(p.bytes)} (предел ${formatSize(p.limit)}).`;
    body.replaceChildren(
      ...p.files.map((f) => {
        const tr = el('tr', { id: `file-${f.rel}` });
        tr.append(el('td', { textContent: f.rel }), el('td', { textContent: formatSize(f.size) }));
        return tr;
      }),
    );
    plugins.textContent =
      p.plugins.length > 0 || p.marketplaces.length > 0 ? `На хосте будут поставлены плагины Claude: ${p.plugins.join(', ') || 'нет'}; маркетплейсы: ${p.marketplaces.map((m) => m.name).join(', ') || 'нет'}.` : '';
    skipped.textContent = p.skipped.length > 0 ? `Не уйдёт: ${p.skipped.join('; ')}.` : '';
    checks.clear();
    const parts: HTMLElement[] = [];
    if (p.mcp.length > 0) {
      parts.push(el('p', { className: 'hint', textContent: 'Серверы MCP (без env и headers; команда и аргументы уходят как есть - отметьте только те, что безопасно запускать на хосте):' }));
      for (const m of p.mcp) parts.push(row(`mcp-${m.name}`, `${m.name}: ${m.line}`, m.selected));
    }
    if (p.env.length > 0) {
      parts.push(el('p', { className: 'hint', textContent: 'Переменные env из settings.json (значения уходят в окружение агента; в них бывают секреты):' }));
      for (const e of p.env) parts.push(row(`env-${e.name}`, e.name, e.selected));
    }
    optional.replaceChildren(...parts);
    on.textContent = p.enabled ? 'Сохранить' : 'Включить';
    on.disabled = false;
    off.disabled = !p.enabled;
  };

  const chosen = (prefix: string): string[] => [...checks.entries()].filter(([key, box]) => key.startsWith(prefix) && box.checked).map(([key]) => key.slice(prefix.length));

  async function save(enabled: boolean): Promise<void> {
    if (!preview) return;
    on.disabled = true;
    off.disabled = true;
    try {
      render((await ctx.commands.run('remote-sessions.mirror.set', enabled, preview.seen, chosen('mcp-'), chosen('env-'))) as MirrorPreview);
      showError('');
      await ctx.modal?.close(enabled).catch(() => undefined);
    } catch (e) {
      showError(messageOf(e));
      if (preview) {
        on.disabled = false;
        off.disabled = !preview.enabled;
      }
    }
  }

  on.addEventListener('click', () => void save(true));
  off.addEventListener('click', () => void save(false));
  close.addEventListener('click', () => void ctx.modal?.close().catch(() => undefined));

  void (async () => {
    try {
      const p = (await ctx.commands.run('remote-sessions.mirror.preview')) as MirrorPreview;
      if (!disposed) render(p);
    } catch (e) {
      if (!disposed) showError(messageOf(e));
    }
  })();

  return {
    dispose: () => {
      disposed = true;
      root.replaceChildren();
    },
  };
}
