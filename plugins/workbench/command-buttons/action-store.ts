// Слои действий фичи 22 на диске: раздел `actions` файла проекта (им владеет `projects`) и `actions.json` каталога данных плагина рядом с `commands.json`.
// Перенос src/main/action-store.ts ai-cyborg (0406ec7); прежних файлов действий рядом с файлом воркспейса нет: данные не переносятся (решение 7 в #6).

import { canonicalJson, type ActionsConfig, type CommandEntry, type FileLayer } from './commands.ts';
import type { LayerSnapshot, ProjectCommands, ProjectLayer } from './service.ts';
import type { FileRead } from './stores.ts';

export interface ActionStoreDeps {
  commands: { read(): Promise<FileRead>; saveCommands(commands: unknown[]): Promise<void> };
  actions: { read(): Promise<FileRead>; write(value: unknown): Promise<void> };
  project: ProjectLayer;
}

/** Набор обоих слоёв и проект, чей слой прочитан. */
export interface LoadedActions {
  config: ActionsConfig;
  project: ProjectCommands | null;
  snapshots: Record<FileLayer, LayerSnapshot>;
}

const CHANGED = 'Кнопки изменились на диске после открытия окна';
const NOT_OPEN = 'Проект не выбран';
const textOf = (value: unknown): string => (value === undefined ? '' : canonicalJson(value));

function checkActions(read: FileRead): FileRead {
  if (read.problem || read.raw === undefined) return read;
  const shape = read.raw as { version?: unknown; entries?: unknown } | null;
  if (typeof read.raw !== 'object' || shape === null || Array.isArray(read.raw) || !Array.isArray(shape.entries)) {
    return { raw: undefined, problem: 'Раздел действий: нужен { "version": 1, "entries": [ ... ] }' };
  }
  if (shape.version !== 1) return { raw: undefined, problem: `Раздел действий: версия ${JSON.stringify(shape.version)} не поддерживается, нужна 1` };
  return { raw: read.raw };
}

const projectActions = (project: ProjectCommands): FileRead => (project.problem ? { raw: undefined, problem: project.problem } : checkActions({ raw: project.actions }));

export class ActionStore {
  readonly #deps: ActionStoreDeps;

  constructor(deps: ActionStoreDeps) {
    this.#deps = deps;
  }

  /** `projectId` - слой названного проекта, без него - выбранного. */
  async load(projectId?: string): Promise<LoadedActions> {
    const commands = await this.#deps.commands.read();
    const rawGlobal = await this.#deps.actions.read();
    const global = checkActions(rawGlobal);
    const project = await this.#deps.project.read(projectId);
    const workspace: FileRead = project === null ? { raw: undefined } : projectActions(project);
    return {
      config: {
        global: commands.raw,
        ...(commands.problem && { globalProblem: commands.problem }),
        workspace: project?.commands,
        globalActions: global.raw,
        ...(global.problem && { globalActionsProblem: global.problem }),
        workspaceActions: workspace.raw,
        ...(workspace.problem && { workspaceActionsProblem: workspace.problem }),
      },
      project,
      snapshots: {
        global: { commands: textOf(commands.raw), actions: rawGlobal.problem ? `\u0000${rawGlobal.problem}` : textOf(rawGlobal.raw) },
        workspace: project === null ? { commands: '', actions: '' } : { commands: textOf(project.commands), actions: textOf(project.actions) },
      },
    };
  }

  /** Оба раздела слоя; base - снимок, который читало окно: расхождение любого из них - отказ. */
  async saveLayer(layer: FileLayer, files: { commands: CommandEntry[]; actions: unknown }, base?: LayerSnapshot, projectId?: string): Promise<void> {
    const loaded = await this.load(projectId);
    const own = loaded.project;
    if (layer === 'workspace') {
      if (own === null) throw new Error(NOT_OPEN);
      if (own.problem) throw new Error(`${own.problem}: исправьте его, кнопки записаны не были`);
    }
    const problem = layer === 'global' ? (loaded.config.globalProblem ?? loaded.config.globalActionsProblem) : loaded.config.workspaceActionsProblem;
    if (problem) throw new Error(`${problem}: исправьте его, кнопки записаны не были`);
    if (base !== undefined) {
      const now = loaded.snapshots[layer];
      if (now.commands !== base.commands || now.actions !== base.actions) throw new Error(CHANGED);
    }
    const before = layer === 'global' ? loaded.config.globalActions : loaded.config.workspaceActions;
    const entries = (files.actions as { entries?: unknown } | null)?.entries;
    const empty = !Array.isArray(entries) || entries.length === 0;
    const actions = empty ? (before === undefined ? undefined : { version: 1, entries: [] }) : files.actions;
    if (layer === 'workspace') return this.#deps.project.save((own as ProjectCommands).id, files.commands, actions);
    // Два файла каталога данных: сбой второй записи возвращает первый, чтобы слой не остался наполовину новым.
    if (actions !== undefined) await this.#deps.actions.write(actions);
    try {
      await this.#deps.commands.saveCommands(files.commands);
    } catch (error) {
      if (actions !== undefined) await this.#deps.actions.write(before ?? { version: 1, entries: [] }).catch(() => undefined);
      throw error;
    }
  }
}
