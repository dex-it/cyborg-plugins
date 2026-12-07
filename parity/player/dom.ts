// DOM видов в Node: jsdom вместо фрейма окна. Эталон записей говорит строками видов, а не разметкой: `textOf` даёт видимый текст узла одной строкой,
// `rows` - по строке на каждый найденный узел.

import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const GLOBALS = ['window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'HTMLAnchorElement', 'getComputedStyle'] as const;

export interface Dom extends Disposable {
  readonly window: JSDOM['window'];
  /** Новый корень вида в документе. */
  root(): HTMLElement;
}

export function openDom(): Dom {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
  const before = GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  for (const name of GLOBALS) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: name === 'window' ? dom.window : (dom.window as unknown as Record<string, unknown>)[name] });
  // jsdom не прокручивает: виды зовут это у выбранной строки.
  dom.window.Element.prototype.scrollIntoView = () => undefined;
  return {
    window: dom.window,
    root: () => dom.window.document.body.appendChild(dom.window.document.createElement('div')),
    [Symbol.dispose]: () => {
      for (const [name, descriptor] of before) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
      dom.window.close();
    },
  };
}

const SILENT = new Set(['STYLE', 'SCRIPT', 'LINK', 'TEMPLATE']);

const collect = (node: Node, out: string[]): void => {
  if (node.nodeType === 3) {
    out.push(node.textContent ?? '');
    return;
  }
  const element = node as HTMLElement;
  if (node.nodeType === 1 && (element.hidden || SILENT.has(element.tagName))) return;
  for (const child of node.childNodes) collect(child, out);
};

/** Видимый текст узла: скрытые ветки пропущены, пробелы схлопнуты. */
export function textOf(node: Node | null | undefined): string {
  if (!node) return '';
  const parts: string[] = [];
  collect(node, parts);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

export const all = <T extends HTMLElement = HTMLElement>(root: ParentNode, selector: string): T[] => [...root.querySelectorAll<T>(selector)];
export const rows = (root: ParentNode, selector: string): string[] => all(root, selector).map((e) => textOf(e));

export function one<T extends HTMLElement = HTMLElement>(root: ParentNode, selector: string, text?: string): T {
  const found = all<T>(root, selector).find((e) => text === undefined || textOf(e) === text);
  assert.ok(found, `нет узла ${selector}${text === undefined ? '' : ` «${text}»`}: ${textOf(root as Node).slice(0, 400)}`);
  return found;
}

export const click = (element: HTMLElement): void => void element.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

export function type(input: HTMLInputElement | HTMLElement, value: string): void {
  (input as HTMLInputElement).value = value;
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
}

export const press = (element: HTMLElement, key: string): void => void element.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));

/** Ждёт условие опросом: ответы приходят из процессов-хостов и от ОС. */
export async function until<T>(what: string, cond: () => T | Promise<T>, timeout = 20_000): Promise<NonNullable<T>> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await cond();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) assert.fail(`не дождались: ${what}`);
    await sleep(20);
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
