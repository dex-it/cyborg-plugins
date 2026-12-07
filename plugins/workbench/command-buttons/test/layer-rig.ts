// Стенд хранилищ слоёв: общий слой - настоящие файлы каталога данных плагина, слой проекта - файл `.cyborg/project.json` главного репозитория,
// которым в приложении владеет `projects` (его поведение проверено в project.test.ts и в тестах `projects`).
import fs from 'node:fs';
import path from 'node:path';
import type { OsFs } from '@cyborg-harness/contracts';
import { ActionStore } from '../action-store.ts';
import type { ProjectLayer } from '../service.ts';
import { ActionFile, CommandStore } from '../stores.ts';
import { nodeFs } from './node-fs.ts';

type Layer = 'global' | 'workspace';

export function layerRig(userData: string) {
  const projectJson = path.join(userData, 'main-repo', '.cyborg', 'project.json');
  const readProject = (): { commands?: unknown; actions?: unknown; problem?: string } => {
    if (!fs.existsSync(projectJson)) return {};
    try {
      return JSON.parse(fs.readFileSync(projectJson, 'utf8'));
    } catch {
      return { problem: `Файл проекта ${projectJson} не разобран` };
    }
  };
  const writeProject = (change: Record<string, unknown>): void => {
    fs.mkdirSync(path.dirname(projectJson), { recursive: true });
    fs.writeFileSync(projectJson, JSON.stringify({ ...readProject(), ...change }));
  };
  const project: ProjectLayer = {
    read: async () => ({ id: 'p', name: 'P', commands: undefined, ...readProject() }),
    save: async (_id, commands, actions) => writeProject({ commands, ...(actions !== undefined && { actions }) }),
  };
  const commands = new CommandStore(nodeFs as unknown as OsFs, path.join(userData, 'commands.json'));
  const actions = new ActionFile(nodeFs as unknown as OsFs, path.join(userData, 'actions.json'));
  const store = new ActionStore({ commands, actions, project });
  const writeOwn = (layer: Layer, entries: unknown[]): void => {
    const own = { version: 1, entries };
    if (layer === 'global') fs.writeFileSync(actions.file, JSON.stringify(own));
    else writeProject({ actions: own });
  };
  const readOwn = (layer: Layer): any[] => {
    const raw = layer === 'global' ? (fs.existsSync(actions.file) ? JSON.parse(fs.readFileSync(actions.file, 'utf8')) : undefined) : readProject().actions;
    return (raw as { entries?: any[] } | undefined)?.entries ?? [];
  };
  return { projectJson, commands, actions, project, store, writeOwn, readOwn };
}
