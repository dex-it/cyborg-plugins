// Слой «Проект»: разделы `commands` и `actions` файла проекта. Файлом владеет `projects` (`cyborg.projects` 1.1), здесь - только выбор проекта и обращение к нему.

import type { Remote } from '@cyborg-harness/contracts';
import type { ProjectsV11 } from '@cyborg-plugins/contracts';
import { NOT_OPEN, type ProjectLayer } from './service.ts';

export function projectLayer(owner: () => Remote<ProjectsV11> | undefined): ProjectLayer {
  return {
    async read(id) {
      const projects = owner();
      if (!projects || typeof projects.projectFile !== 'function') return null;
      // Как в ai-cyborg: выбранный проект, а пока выбора нет - первый.
      const found = id === undefined ? ((await projects.selected()) ?? (await projects.list())[0]) : (await projects.list()).find((p) => p.id === id);
      if (!found) return null;
      const file = await projects.projectFile(found.id);
      // Репозитория у проекта нет - писать слой некуда.
      if (file.file === null) return null;
      return { id: found.id, name: found.name, commands: file.commands, actions: file.actions, ...(file.problem && { problem: file.problem }) };
    },
    async save(id, commands, actions) {
      const projects = owner();
      if (!projects || typeof projects.writeProjectFile !== 'function') throw new Error(NOT_OPEN);
      await projects.writeProjectFile(id, { commands, ...(actions !== undefined && { actions }) });
    },
  };
}
