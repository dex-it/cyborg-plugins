// Что главная часть и вид передают друг другу.

import type { ExtContext, ExtTab } from './extensions-model.ts';

/** Вкладки окна; у каждой свой пункт меню. */
export const TABS: readonly ExtTab[] = ['marketplaces', 'installed', 'mcp', 'hubs'];

/** Данные модального окна: вкладка из пункта меню, проект и активная сессия на момент открытия, размер прошлого раза. */
export interface OpenData {
  readonly tab: ExtTab;
  readonly context: ExtContext;
  readonly height: number;
  readonly width: number;
}

/** Размер окна меняет человек за ручку в углу (`ctx.modal.resize`; ширина - ядро rc.16); пределы ядра - 100..4096. */
export const DEFAULT_WIDTH = 920;
export const MIN_WIDTH = 520;
export const MAX_WIDTH = 4096;
export const DEFAULT_HEIGHT = 600;
export const MIN_HEIGHT = 320;
export const MAX_HEIGHT = 4096;
