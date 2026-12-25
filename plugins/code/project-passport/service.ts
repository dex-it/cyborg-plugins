// Счёт паспорта проекта и действия окна (ai-cyborg: PassportService, ADR-0023): файлы проверяются, состояние пишется только по нажатию человека.
// Проекты и отметка главного репозитория - у `projects`; плагин получает их через `deps`, поэтому тесты идут без ядра.

import { capabilityFile, loadState, readCapabilityFile, saveState, sha256, pointerOk, type PassportFs } from './files.ts';
import { CAPABILITIES, capabilityById, emptyState, GROUPS, OUTCOME_TEXT, REASON_TEXT, type CapabilityView, type PassportState, type PassportView, type RepoView } from './model.ts';

export const NEED_MAIN_TEXT = 'Отметьте главный репозиторий';

export interface PassportProject {
  readonly id: string;
  readonly name: string;
  readonly repos: readonly string[];
}

export type PassportAction =
  | { readonly op: 'notNeeded' | 'needed'; readonly capability: string }
  | { readonly op: 'confirmApprox' | 'confirmAnswer' | 'rejectAnswer'; readonly capability: string; readonly repo: string }
  | { readonly op: 'setMain'; readonly repo: string };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Действие из окна: вид недоверен, способность - из перечня, репозиторий - из проекта. */
export function validateAction(value: unknown, repos: readonly string[]): PassportAction | null {
  if (!isRecord(value) || typeof value.op !== 'string') return null;
  const { op } = value;
  if (op === 'setMain') return typeof value.repo === 'string' && repos.includes(value.repo) ? { op, repo: value.repo } : null;
  if (typeof value.capability !== 'string' || !capabilityById(value.capability)) return null;
  if (op === 'notNeeded' || op === 'needed') return { op, capability: value.capability };
  if (op === 'confirmApprox' || op === 'confirmAnswer' || op === 'rejectAnswer') {
    return typeof value.repo === 'string' && repos.includes(value.repo) ? { op, capability: value.capability, repo: value.repo } : null;
  }
  return null;
}

export interface PassportDeps {
  readonly fs: PassportFs;
  /** Проект по идентификатору; нет - `null`. */
  project(id: string): Promise<PassportProject | null>;
  /** Отметка главного репозитория (`cyborg.projects.markedRepo`). */
  marked(projectId: string): Promise<string | null>;
  /** Ставит отметку (`projects.set-main`). */
  setMain(projectId: string, repo: string): Promise<void>;
}

export class PassportService {
  private readonly deps: PassportDeps;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(deps: PassportDeps) {
    this.deps = deps;
  }

  async project(id: unknown): Promise<PassportProject> {
    const found = typeof id === 'string' ? await this.deps.project(id) : null;
    if (!found) throw new Error('Проект не найден');
    return found;
  }

  /** Главный репозиторий паспорта: у проекта из одного репозитория он сам, у нескольких - только отметка человека (D-24, D-47). */
  async mainOf(project: PassportProject): Promise<string | null> {
    if (project.repos.length === 1) return project.repos[0] ?? null;
    return this.deps.marked(project.id);
  }

  /** Записи состояния по одной: два нажатия не теряют друг друга. */
  write(repo: string, change: (state: PassportState) => void): Promise<void> {
    const task = (): Promise<void> => saveState(this.deps.fs, repo, change);
    const result = this.queue.then(task, task);
    this.queue = result.catch(() => undefined);
    return result;
  }

  async view(projectId: unknown): Promise<PassportView> {
    return this.compute(await this.project(projectId), (repo) => repo);
  }

  /** Счёт точки и окна: файлы - в деревьях `dirOf` (D-55), состояние - всегда в рабочей копии (D-59). */
  async compute(project: PassportProject, dirOf: (repo: string) => string): Promise<PassportView> {
    const { fs } = this.deps;
    const main = await this.mainOf(project);
    const problems: string[] = [];
    const states = new Map<string, PassportState>();
    const closedRepos = new Set<string>();
    for (const repo of project.repos) {
      try {
        await fs.stat(repo);
      } catch {
        closedRepos.add(repo);
        problems.push(`Репозиторий ${repo} недоступен: каталога нет или человек не выбрал его в свойствах проекта.`);
      }
      // В worktree незакоммиченного state.json нет (D-59).
      const loaded = closedRepos.has(repo) ? { state: emptyState(), problem: null } : await loadState(fs, repo);
      states.set(repo, loaded.state);
      if (loaded.problem) problems.push(loaded.problem);
    }
    const notNeeded = new Set((main ? states.get(main) : undefined)?.notNeeded ?? []);
    const capabilities: CapabilityView[] = [];
    for (const group of GROUPS) {
      for (const cap of CAPABILITIES.filter((c) => c.group === group.id)) {
        // Техника проверяется в каждом репозитории, остальное - только в главном (FR-20009).
        const repos = cap.group === 'tech' ? project.repos : main ? [main] : [];
        for (const repo of repos) {
          const state = states.get(repo) ?? emptyState();
          const file = closedRepos.has(repo) ? { content: null, hash: null, all: ['missing' as const] } : await capabilityFile(fs, dirOf(repo), cap, state);
          if ('problem' in file && file.problem) problems.push(file.problem);
          const probe = state.probe?.outcomes[cap.id] ?? null;
          // Закрытие действует, пока файл тот же (D-56): заменяет исход пробы и «Подтвердить», не пробел по файлам; из worktree окно видит его после слияния (D-59).
          const closed = file.hash !== null && state.closed[cap.id]?.hash === file.hash;
          // Найденный проверенный ответ заменяет паспортный файл, принятый человеком - и его метки (D-53).
          const fileWhy = closed || probe?.outcome !== 'found' ? file.all : probe.confirmed ? [] : file.all.filter((r) => r === 'warn' || r === 'approx');
          const reasons: string[] = fileWhy.map((r) => REASON_TEXT[r]);
          if (probe && !closed) {
            if (probe.outcome !== 'found') reasons.push(OUTCOME_TEXT[probe.outcome]);
            else if (cap.semantic && !probe.confirmed) reasons.push('ждёт подтверждения');
          }
          const off = notNeeded.has(cap.id);
          capabilities.push({
            id: cap.id,
            group: cap.group,
            name: cap.name,
            question: cap.question,
            file: cap.file,
            repo,
            notNeeded: off,
            fileReasons: [...fileWhy],
            hasApprox: !!file.content?.includes('≈'),
            probe,
            reasons,
            gap: !off && reasons.length > 0,
            semantic: cap.semantic,
            closed,
          });
        }
      }
    }
    const repos: RepoView[] = [];
    let pointerGaps = 0;
    for (const repo of project.repos) {
      const isMain = repo === main;
      const ok = project.repos.length > 1 && main && !isMain ? await pointerOk(fs, dirOf(repo), dirOf(main)) : null;
      if (ok === false) pointerGaps++;
      repos.push({ repo, main: isMain, pointerOk: ok });
    }
    const count = capabilities.filter((c) => c.gap).length + pointerGaps;
    // Проект из нескольких репозиториев без отметки главного не проверен, а не «чист»; у проекта без репозиториев пробелов нет («✓», HA-2005).
    const level = count > 0 ? 'gaps' : project.repos.length > 1 && !main ? 'unchecked' : 'clear';
    return { projectId: project.id, level, count, repos, mainRepo: main, capabilities, problems: [...new Set(problems)] };
  }

  /** Действие разработчика: запись состояния выполняет главная часть, окно только передаёт нажатие (NFR-20002, D-46). */
  async act(projectId: unknown, value: unknown): Promise<PassportView> {
    const project = await this.project(projectId);
    const action = validateAction(value, project.repos);
    if (!action) throw new Error('Некорректное действие паспорта');
    if (action.op === 'setMain') {
      await this.deps.setMain(project.id, action.repo);
      return this.view(project.id);
    }
    const cap = capabilityById(action.capability);
    if (!cap) throw new Error('Некорректное действие паспорта');
    if (action.op === 'notNeeded' || action.op === 'needed') {
      const main = await this.mainOf(project);
      if (!main) throw new Error(NEED_MAIN_TEXT);
      await this.write(main, (s) => {
        s.notNeeded = action.op === 'notNeeded' ? [...s.notNeeded, cap.id] : s.notNeeded.filter((id) => id !== cap.id);
      });
    } else if (action.op === 'confirmApprox') {
      const file = await readCapabilityFile(this.deps.fs, action.repo, cap);
      if (file.content === null || !file.content.includes('≈')) throw new Error('В файле нет метки «≈»: подтверждать нечего');
      const hash = await sha256(file.content);
      await this.write(action.repo, (s) => {
        s.approxConfirmed[cap.id] = hash;
      });
    } else if ('repo' in action) {
      await this.write(action.repo, (s) => {
        const entry = s.probe?.outcomes[cap.id];
        if (!entry || entry.outcome !== 'found') throw new Error('У способности нет найденного пробой ответа');
        if (action.op === 'confirmAnswer') entry.confirmed = true;
        else {
          entry.outcome = 'invented';
          delete entry.confirmed;
        }
      });
    }
    return this.view(project.id);
  }
}
