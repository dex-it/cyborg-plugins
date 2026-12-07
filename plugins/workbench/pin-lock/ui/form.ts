// Общее для вида и экрана замка: поля PIN, таблица стилей и текст исхода команды.

import type { Outcome } from '../index.ts';

export function pinInput(id: string, label: string): HTMLInputElement {
  const input = Object.assign(document.createElement('input'), { id, type: 'password', autocomplete: 'off', placeholder: label });
  input.setAttribute('aria-label', label);
  return input;
}

export function button(id: string, text: string): HTMLElement {
  const b = document.createElement('cy-button');
  b.id = id;
  b.textContent = text;
  return b;
}

export const stylesheet = (): HTMLLinkElement => Object.assign(document.createElement('link'), { rel: 'stylesheet', href: new URL('./pin.css', import.meta.url).href });

export function describe(outcome: Outcome, done: string): string {
  if (outcome.ok) return done;
  const pause = outcome.retryInSeconds === undefined ? '' : ` Следующая попытка через ${String(outcome.retryInSeconds)} с.`;
  if (outcome.reason === 'format') return 'PIN - от 4 до 64 символов без пробелов.';
  if (outcome.reason === 'no-pin') return 'PIN не задан.';
  return `${outcome.reason === 'wrong' ? 'Неверный PIN.' : 'Попытки временно не принимаются.'}${pause}`;
}

export const failure = (error: unknown): string => `отказ: ${error instanceof Error ? error.message : String(error)}`;
