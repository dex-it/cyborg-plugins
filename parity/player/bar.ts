// Полоса кнопок активной вкладки в сценариях S04 и S14.

import { all, click, textOf } from './dom.ts';

/** Четыре кнопки мира записей ai-cyborg: тогда встроенные, после ai-cyborg#104 встроенных нет и они лежат в общем наборе человека. */
export const PHRASES = [
  { label: 'Сливай', text: 'сливай', submit: true, hotkey: 'F1' },
  { label: 'Сделай PR', text: 'сделай PR', submit: true, hotkey: 'F2' },
  { label: 'Мердж', text: 'открой PR и смерджи', hotkey: 'F3' },
  { label: 'Приберись', text: 'приберись', submit: true, hotkey: 'F4' },
];

/** Кнопки в порядке экрана: у полосы предложенных моделью `order: 1` (`sessions/ui/ui.css`), она стоит после кнопок-команд, хотя в разметке раньше. */
export function barButtons(root: HTMLElement): HTMLElement[] {
  const pane = all(root, '.pane').find((p) => !p.hidden);
  return pane ? [...all(pane, '.command-bar:not(.suggested-bar) .command-button'), ...all(pane, '.suggested-bar .command-button')] : [];
}

/** Подписи кнопок: у предложенной моделью под подписью ещё реплика, она не подпись. */
export const barLabels = (root: HTMLElement): string[] => barButtons(root).map((b) => textOf(b.firstChild));

export const barButton = (root: HTMLElement, label: string): HTMLElement | undefined => barButtons(root).find((b) => textOf(b.firstChild) === label);

export function press(root: HTMLElement, label: string): void {
  const button = barButton(root, label);
  if (!button) throw new Error(`на полосе нет «${label}»: ${barLabels(root).join(', ')}`);
  click(button);
}
