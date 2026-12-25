import type { LineHit, MatchRange, SearchOptions } from './pattern.ts';

// Что главная часть отвечает виду. Все ответы - данные, переживающие structuredClone.

export type Mode = 'files' | 'text' | 'changes';
export const MODES: readonly Mode[] = ['files', 'text', 'changes'];

export interface RootInfo {
  readonly path: string;
  readonly label: string;
}

/** Данные модального окна: что открыть и что помнит главная часть. */
export interface OpenData {
  readonly ticket: number;
  readonly mode: Mode;
  readonly roots: readonly RootInfo[];
  /** Запрос живёт до выгрузки плагина (как в ai-cyborg - до закрытия приложения). */
  readonly query: string;
}

/** Главная часть открытому окну: пункт меню или сочетание вызваны повторно (FR-13001). */
export interface ReopenMessage {
  readonly type: 'reopen';
  readonly mode: Mode;
}

/** Что вид отдаёт, закрывая окно выбором. */
export interface Choice {
  readonly path: string;
  readonly line?: number;
}

export interface LoadReply {
  readonly stale?: true;
  /** Файлов во всех корнях. */
  readonly count: number;
  /** Список какого-то корня обрезан пределом. */
  readonly truncated: boolean;
}

export interface FileHitView {
  readonly root: number;
  readonly rel: string;
  readonly name: string;
  readonly range: MatchRange;
}

export interface FilesReply {
  readonly stale?: true;
  /** Список ещё не загружен: вид зовёт `search.load`. */
  readonly loading?: true;
  readonly hits: readonly FileHitView[];
  readonly total: number;
  readonly count: number;
  readonly error?: string;
}

export interface LinesReply {
  readonly stale?: true;
  readonly cancelled?: true;
  readonly hits: readonly LineHit[];
  readonly truncated: boolean;
  readonly error?: string;
}

export type { LineHit, MatchRange, SearchOptions };
