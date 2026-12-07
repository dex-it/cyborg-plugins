import type { Disposable, UiContext } from '@cyborg-harness/contracts';
import type { HostsOpen, HostsTab } from '../dialogs.ts';
import { mountDisk } from './disk.ts';
import { cy, el } from './dom.ts';
import { mountLogin } from './login.ts';

// Окно «Хосты» (src/renderer/app.ts ai-cyborg, `hosts-dialog`): вкладки «Место» и «Вход Claude» вместо двух окон и двух пунктов меню.
// Обе панели живут всё время, пока окно открыто: переключение вкладки не теряет замер места и набранный токен.

const TABS: readonly { id: HostsTab; label: string }[] = [
  { id: 'disk', label: 'Место' },
  { id: 'login', label: 'Вход Claude' },
];

export function mount(root: HTMLElement, ctx: UiContext): Disposable {
  const data = ctx.modal?.data as HostsOpen | undefined;
  const first: HostsTab = data?.tab ?? 'login';
  const sheet = el('link', { rel: 'stylesheet', href: new URL('./dialogs.css', import.meta.url).href });
  const intro = el('p', { className: 'hint', textContent: 'Удалённые сессии Claude Code на серверах проекта по SSH.' });
  const tabs = cy('cy-tabs', { id: 'hosts-tabs', tabs: TABS, selected: first }) as unknown as HTMLElement & { selected: string };
  tabs.setAttribute('label', 'Хосты');
  const panels: Record<HostsTab, HTMLDivElement> = {
    disk: el('div', { id: 'hosts-disk', className: 'panel' }),
    login: el('div', { id: 'hosts-login', className: 'panel' }),
  };
  const show = (tab: HostsTab): void => {
    tabs.selected = tab;
    for (const { id } of TABS) panels[id].hidden = id !== tab;
  };
  const close = cy('cy-button', { id: 'close', textContent: 'Закрыть' });
  const actions = el('div', { className: 'actions' });
  actions.append(close);
  const page = el('div', { className: 'dialog' });
  page.append(intro, tabs, panels.disk, panels.login, actions);
  root.append(sheet, page);
  show(first);

  tabs.addEventListener('cy-select', (event) => show((event as CustomEvent<{ id: HostsTab }>).detail.id));
  close.addEventListener('click', () => void ctx.modal?.close().catch(() => undefined));
  const views = [mountDisk(panels.disk, ctx), mountLogin(panels.login, ctx)];

  return {
    dispose: () => {
      for (const view of views) view.dispose();
      root.replaceChildren();
    },
  };
}
