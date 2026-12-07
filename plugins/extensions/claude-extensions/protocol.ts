// Что главная часть и вид передают друг другу.

import type { ExtContext, ExtTab } from './extensions-model.ts';

export const TABS: readonly ExtTab[] = ['marketplaces', 'installed', 'mcp', 'hubs'];
/** Вкладки, у которых есть свой пункт меню; «Хабы» открываются внутри окна. */
export const MENU_TABS: readonly ExtTab[] = ['marketplaces', 'installed', 'mcp'];

/** Данные модального окна: вкладка из пункта меню, проект и активная сессия на момент открытия, высота прошлого раза. */
export interface OpenData {
  readonly tab: ExtTab;
  readonly context: ExtContext;
  readonly height: number;
}

/** Ширина окна фиксирована: вид может менять только высоту (`ctx.modal.resize`). */
export const WINDOW_WIDTH = 920;
export const DEFAULT_HEIGHT = 600;
export const MIN_HEIGHT = 320;
export const MAX_HEIGHT = 4096;
