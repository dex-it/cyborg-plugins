import type { PluginContext, Remote } from '@cyborg-harness/contracts';
import type { GitV11, LaunchPlace, Projects, SessionsV12, PromptId } from '@cyborg-plugins/contracts';
import type { CliRunner } from './cli.ts';
import type { Pool } from './pool.ts';
import type { TrackersService } from './service.ts';
import type { SourceSettings } from './settings.ts';

/**
 * Что главная часть даёт своим частям (`status.ts`, затем `tasks.ts`, `mrs.ts`, `jira.ts`): общий контекст, служба входа и источников, пул, раннер и поставщики чужих контрактов.
 * Часть - модуль `activate<Часть>(env)`, который регистрирует свои команды; `index.ts` только собирает среду и вызывает части по очереди.
 */
export interface TrackersEnv {
  readonly ctx: PluginContext;
  readonly service: TrackersService;
  readonly pool: Pool;
  /** Запуск gh и glab через пул: единственный путь к программам трекеров. */
  readonly run: CliRunner;
  readonly settings: SourceSettings;
  git(): Remote<GitV11> | undefined;
  projects(): Remote<Projects> | undefined;
  /** Поставщик сессий; нет или старше 1.2 - привязки и старта по задаче нет. */
  sessions(): Remote<SessionsV12> | undefined;
  /** Шаблон первого сообщения из `cyborg.prompts`; поставщика нет - `undefined` (встроенный текст). Негодный шаблон - отказ с причиной. */
  template(id: PromptId): Promise<string | undefined>;
  /** Шаблон своей кнопки запуска (`cyborg.launch-buttons`); отказ с причиной - сессия не стартует. */
  own(place: LaunchPlace, label: string): Promise<string>;
  /** Регистрация команды: снимается при выгрузке плагина. */
  reg(name: string, handler: (...args: unknown[]) => unknown): void;
}

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
