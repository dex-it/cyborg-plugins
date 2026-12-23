// Область «Трекер по HTTP»: токен хаба и список открытых задач или MR проекта. Хабы правит человек в настройке: плагин свой список сети расширить не может.

import type { Disposable, UiContext, UiModule } from '@cyborg-harness/contracts';
import type { Hub, Listing } from '../contracts.ts';

const NO_HUBS = 'Хабов нет: добавьте адрес в настройку пользователя, раздел trackers-http, поле hubs.';

function button(id: string, text: string): HTMLElement {
  const b = document.createElement('cy-button');
  b.id = id;
  b.textContent = text;
  return b;
}

function option(value: string, text: string): HTMLOptionElement {
  return Object.assign(document.createElement('option'), { value, textContent: text });
}

export function mount(root: HTMLElement, ctx: UiContext): Disposable {
  const sheet = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: new URL('./http.css', import.meta.url).href });
  const pane = Object.assign(document.createElement('div'), { className: 'pane' });
  const hub = Object.assign(document.createElement('select'), { id: 'hub' });
  const token = Object.assign(document.createElement('input'), { id: 'token', type: 'password', autocomplete: 'off', placeholder: 'Токен (read_api)' });
  const save = button('save', 'Сохранить токен');
  const forget = button('forget', 'Забыть токен');
  const project = Object.assign(document.createElement('input'), { id: 'project', placeholder: 'группа/проект или id' });
  const saved = ctx.state.value as { project?: unknown } | undefined;
  if (typeof saved?.project === 'string') project.value = saved.project;
  const kind = Object.assign(document.createElement('select'), { id: 'kind' });
  kind.append(option('issues', 'Задачи'), option('merge_requests', 'MR'));
  const show = button('show', 'Показать');
  const status = Object.assign(document.createElement('output'), { id: 'status' });
  const items = Object.assign(document.createElement('ul'), { id: 'items' });
  pane.append(hub, token, save, forget, project, kind, show, status, items);
  root.append(sheet, pane);

  let hubs: readonly Hub[] = [];
  let request = 0;
  const say = (text: string): void => void (status.textContent = text);
  const failed = (error: unknown): void => say(error instanceof Error ? error.message : String(error));

  const refresh = async (): Promise<void> => {
    const chosen = hub.value;
    hubs = ((await ctx.commands.run('trackers-http.hubs')) as Hub[]).filter((h) => h.invalid !== true);
    hub.replaceChildren(...hubs.map((h) => option(h.address, `${h.address}${h.hasToken ? '' : ' (нет токена)'}`)));
    hub.value = hubs.some((h) => h.address === chosen) ? chosen : (hubs[0]?.address ?? '');
    if (hubs.length === 0) say(NO_HUBS);
    else if (status.textContent === NO_HUBS) say('');
  };

  save.addEventListener('click', () => {
    const value = token.value.trim();
    token.value = '';
    void ctx.commands
      .run('trackers-http.set-token', hub.value, value)
      .then(() => (say('Токен сохранён.'), refresh()))
      .catch(failed);
  });
  forget.addEventListener('click', () => {
    void ctx.commands
      .run('trackers-http.clear-token', hub.value)
      .then(() => (say('Токен забыт.'), refresh()))
      .catch(failed);
  });
  show.addEventListener('click', () => {
    const mine = ++request;
    const path = project.value.trim();
    void ctx.state.set({ project: path }).catch(failed);
    items.replaceChildren();
    say('Загружаю');
    void ctx.commands.run('trackers-http.list', hub.value, kind.value, path).then(
      (value) => {
        // Ответ прежнего запроса не перетирает новый.
        if (mine !== request) return;
        const listing = value as Listing;
        items.replaceChildren(
          ...listing.items.map((item) => {
            const row = document.createElement('li');
            row.append(Object.assign(document.createElement('span'), { textContent: `${listing.kind === 'issues' ? '#' : '!'}${item.id} ${item.title}` }), Object.assign(document.createElement('small'), { textContent: item.url }));
            return row;
          }),
        );
        say(listing.truncated ? `Показаны первые ${String(listing.items.length)}, список неполон.` : `Открытых: ${String(listing.items.length)}.`);
      },
      (error: unknown) => (mine === request ? failed(error) : undefined),
    );
  });

  void refresh().catch(failed);
  // Настройку правят в файле: при каждом показе список хабов читается заново.
  const shown = ctx.onVisibilityChange((visible) => void (visible && refresh().catch(failed)));
  return {
    dispose: () => {
      shown.dispose();
      root.replaceChildren();
    },
  };
}

mount satisfies UiModule<HTMLElement>['mount'];
