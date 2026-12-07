// S15 «Второй воркспейс»: после смены воркспейса приложение показывает его проекты и заголовок. Меню «Открыть…», замена окна, замок и список недавних - дело приложения.

import { mount as mountProjects } from '../../plugins/code/projects/ui/projects.ts';
import { until } from '../player/dom.ts';
import type { Scenario } from '../player/play.ts';
import type { Mounted, World } from '../player/world.ts';

type List = HTMLElement & { items?: { label: string }[] };

async function names(w: World, view: Mounted, expected: number): Promise<string> {
  const list = view.root.querySelector<List>('#projects') as List;
  await until('проекты в списке', () => list.items?.length === expected);
  return (list.items ?? []).map((i) => i.label).join('\n');
}

const scenario: Scenario = {
  async play(w) {
    await w.statusButton();
    const before = await names(w, w.mount('projects', 'projects', mountProjects), 2);
    await w.settle();
    await w.openWorkspace('second', { projects: [{ id: 's1', name: 'Second', description: '', repos: [w.repo] }], lastProjectId: 's1', settings: { s1: { trackers: { github: false, gitlab: false } } } });
    await w.statusButton();
    const after = await names(w, w.mount('projects', 'projects', mountProjects), 1);
    await w.settle();
    return { ...(await w.observe()), views: { 'проект до': before, 'проект после': after, заголовок: w.kernel.window.title } };
  },
};

export default scenario;
