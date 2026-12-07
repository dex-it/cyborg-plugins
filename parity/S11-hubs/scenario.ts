// S11 «Хаб: отключение и подключение магазина»: вкладка «Хабы», встроенный хаб отключается и включается, «Подключить…» у магазина хаба зовёт
// `claude plugin marketplace add dex-it/ai-kit --scope local --json`.

import { click, one, textOf, until } from '../player/dom.ts';
import { channels, labels, openExtensions, rowButton } from '../player/extensions.ts';
import type { Scenario } from '../player/play.ts';

const scenario: Scenario = {
  world: { claudeHome: true },
  async play(w) {
    await w.sessionsView();
    await w.statusButton();
    const ext = await openExtensions(w, 'marketplaces');
    const { root } = ext.view;
    // Полосу вкладок рисует компонент ядра `cy-tabs`; вид слушает его событие выбора.
    one(root, '#ext-tabs').dispatchEvent(new window.CustomEvent('cy-select', { detail: { id: 'hubs' } }));
    await until('встроенные хабы', () => ['Anthropic', 'claude-plugins-official', 'dex-claude-marketplace'].every((l) => labels(root).includes(l)));
    click(await until('отключить Anthropic', () => rowButton(root, 'Anthropic', 'Отключить')));
    await until('магазины Anthropic скрыты', () => !labels(root).includes('claude-community'));
    click(await until('включить Anthropic', () => rowButton(root, 'Anthropic', 'Подключить')));
    await until('магазины Anthropic вернулись', () => labels(root).includes('claude-community'));
    click(await until('подключить магазин DEX', () => rowButton(root, 'dex-claude-marketplace', 'Подключить…')));
    await until('форма с адресом', () => !one(root, '#ext-action').hidden && one<HTMLInputElement>(root, '#ext-action-source').value === 'dex-it/ai-kit');
    click(one(root, '#ext-action-run'));
    await until('магазин подключён', () => textOf(one(root, '#ext-action-result')) === 'Магазин подключён');
    await until('окно и хабы перечитаны', () => channels(w)['extensions:load']?.length === 2 && channels(w)['extensions:usage']?.length === 2 && channels(w)['hubs:fetch']?.length === 6);
    await w.settle();
    const observed = { ...(await w.observe()), views: {}, channels: { 'menu:extensions': [ext.data.tab], ...w.normalize(channels(w)) } };
    await ext.close();
    return observed;
  },
};

export default scenario;
