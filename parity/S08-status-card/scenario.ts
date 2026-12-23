// S08 «Карточка Статус»: задача Jira в работе, детали по щелчку, «Начать» создаёт сессию по ключу, повторное нажатие возвращает к ней без новой вкладки.

import { mount as mountCard } from '../../plugins/trackers/trackers/ui/status-card.ts';
import { all, click, one, textOf, until } from '../player/dom.ts';
import type { Scenario } from '../player/play.ts';
import type { Mounted, World } from '../player/world.ts';

async function open(w: World, status: Mounted): Promise<Mounted> {
  const button = await until('кнопка «Статус»', () => all(status.root, '#status-toggle').find((b) => !b.hidden));
  // Прежнее окно ядро уже закрыло, а плагин мог об этом ещё не узнать: такой клик он пропускает, поэтому клик повторяется.
  await until('окно карточки', () => {
    if (w.kernel.window.modal?.view === 'status-card') return true;
    click(button);
    return false;
  });
  const card = w.mount('trackers', 'status-card', mountCard);
  try {
    await until('задача Jira в карточке', () => all(card.root, '.status-link').some((e) => textOf(e) === 'SMK-1') && !textOf(card.root).includes('Загрузка'));
  } catch (error) {
    // Без текста карточки отказ на CI не разобрать: не виден, что именно не загрузилось.
    throw new Error(`${(error as Error).message}; в карточке: ${textOf(card.root).replace(/\s+/g, ' ').slice(0, 800)}`);
  }
  return card;
}

async function closed(w: World, card: Mounted): Promise<void> {
  await until('окно закрыто', () => w.kernel.window.modal === undefined);
  card.dispose();
}

const scenario: Scenario = {
  async play(w) {
    const view = await w.sessionsView();
    const status = await w.statusButton();
    let card = await open(w, status);
    click(one(card.root, '.status-link', 'SMK-1'));
    await until('детали задачи', () => textOf(card.root).includes('Комментарий из Jira'));
    // Запись снята innerText окна, где заголовки разделов набраны прописными (`.status-section h3`, status.css); jsdom стилей не применяет.
    for (const heading of all(card.root, '.status-section h3')) heading.textContent = (heading.textContent ?? '').toUpperCase();
    const text = textOf(one(card.root, '.card'));
    await card.ctx.modal?.close();
    await closed(w, card);

    card = await open(w, status);
    click(one(card.root, '.status-item .status-actions cy-button'));
    await closed(w, card);
    await w.ready();

    card = await open(w, status);
    click(await until('кнопка «К сессии»', () => all(card.root, '.status-item .status-actions cy-button').find((b) => textOf(b) === 'К сессии')));
    await closed(w, card);
    await w.settle();
    return { ...(await w.observe()), views: w.normalize({ карточка: text, вкладок: all(view.root, '#strip .tab').length }) };
  },
};

export default scenario;
