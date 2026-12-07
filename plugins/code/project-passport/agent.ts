// Проба паспорта агентом и сессия настройки (ai-cyborg: PassportService, FR-20006, FR-20007, FR-20010, FR-20013). Вкладки - у `sessions`,
// инструменты агент получает по `cyborg.agent-tool`: report_passport - только вкладке пробы, list/close - только вкладке настройки.
// Записи живут в памяти этого запуска (D-58): после перезапуска приложения проба и настройка начинаются заново.

import type { AgentToolResult, AgentToolSpec } from '@cyborg-harness/contracts';
import { capabilityFile, loadState, type PassportFs } from './files.ts';
import { CAPABILITIES, capabilityById, INDEX_FILE, PASSPORT_DIR, REASON_TEXT, STATE_FILE, type ClosedEntry, type PassportState, type ProbeEntry } from './model.ts';
import { CLOSE_PASSPORT_ITEM_TOOL, fixPrompt, LIST_PASSPORT_ITEMS_TOOL, probePrompt, REPORT_PASSPORT_TOOL } from './prompts.ts';
import { NEED_MAIN_TEXT, type PassportProject, type PassportService } from './service.ts';
import { closePassportItemTool, listPassportItemsTool, probeOutcome, reportPassportTool, sourceResolves, validateCloseItem, validateProbeReport } from './tools.ts';

export const NO_CLAUDE_TEXT = 'Нет CLI claude: проба и исправление недоступны';
export const NO_SESSIONS_TEXT = 'Нет плагина sessions: проба и исправление недоступны';

export interface LaunchPlan {
  readonly cwd: string;
  readonly addDirs: readonly string[];
  readonly prompt: string;
}

export interface AgentDeps {
  readonly service: PassportService;
  readonly fs: PassportFs;
  /** Почему проба и исправление недоступны; доступны - `null`. */
  unavailable(): Promise<string | null>;
  /** Открывает вкладку сессии и отдаёт её id. */
  create(plan: LaunchPlan): Promise<string>;
  /** Переход на вкладку; вкладки нет - отказ. */
  reveal(sessionId: string): Promise<void>;
  /** Дерево сессии в репозитории: её worktree, если она ушла в него, иначе сам репозиторий (D-55). */
  tree(sessionId: string, repo: string): Promise<string>;
  /** Паспорт проекта изменился: точке и окну пора перечитать. */
  changed(projectId: string): void;
}

interface ProbeRun {
  readonly projectId: string;
  readonly repos: readonly string[];
  /** Способность -> репозиторий, в состоянии которого пишется её исход. */
  readonly where: ReadonlyMap<string, string>;
  reported: boolean;
}

interface FixRun {
  readonly projectId: string;
  /** Репозиторий строки, у которой нажали «Исправить»: в его дереве сессия пишет и закрывает пункты. */
  readonly repo: string;
}

export interface AgentStatus {
  readonly probing: boolean;
  readonly agentUnavailable: string | null;
  readonly probeNote: string | null;
  /** Живая вкладка настройки паспорта проекта: она одна на проект (D-57). */
  readonly fixSession: string | null;
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class PassportAgent {
  private readonly deps: AgentDeps;
  private readonly probes = new Map<string, ProbeRun>();
  private readonly fixes = new Map<string, FixRun>();
  private readonly notes = new Map<string, string>();
  private readonly probeStarting = new Set<string>();
  private readonly fixStarting = new Map<string, Promise<string>>();
  /** Идущие запуски вкладок: список инструментов ждёт их, чтобы агент не спросил раньше, чем вкладка записана. */
  private readonly launches = new Set<Promise<unknown>>();
  /** Сессии, вышедшие раньше, чем их запуск вернулся. */
  private readonly gone = new Set<string>();

  constructor(deps: AgentDeps) {
    this.deps = deps;
  }

  private isProbing(projectId: string): boolean {
    if (this.probeStarting.has(projectId)) return true;
    for (const run of this.probes.values()) if (run.projectId === projectId && !run.reported) return true;
    return false;
  }

  private fixSessionOf(projectId: string): string | null {
    for (const [id, run] of this.fixes) if (run.projectId === projectId) return id;
    return null;
  }

  isProbe(sessionId: string): boolean {
    const run = this.probes.get(sessionId);
    return run !== undefined && !run.reported;
  }

  isFix(sessionId: string): boolean {
    return this.fixes.has(sessionId);
  }

  async status(projectId: string): Promise<AgentStatus> {
    return {
      probing: this.isProbing(projectId),
      agentUnavailable: await this.deps.unavailable(),
      probeNote: this.notes.get(projectId) ?? null,
      fixSession: this.fixSessionOf(projectId),
    };
  }

  private launch(plan: LaunchPlan, register: (sessionId: string) => void): Promise<string> {
    const task = this.deps.create(plan).then((id) => {
      register(id);
      return id;
    });
    this.launches.add(task);
    const done = (): void => void this.launches.delete(task);
    task.then(done, done);
    return task;
  }

  /** «Проверить агентом»: вкладка в главном репозитории, остальные - добавочными каталогами (FR-20006). */
  async probe(projectId: unknown): Promise<string> {
    const { service, fs } = this.deps;
    const project = await service.project(projectId);
    const off = await this.deps.unavailable();
    if (off) throw new Error(off);
    if (this.isProbing(project.id)) throw new Error('Проба идёт');
    const main = await service.mainOf(project);
    if (!main) throw new Error(NEED_MAIN_TEXT);
    const notNeeded = new Set((await loadState(fs, main)).state.notNeeded);
    const caps = CAPABILITIES.filter((c) => !notNeeded.has(c.id));
    if (!caps.length) throw new Error('Все способности сняты «Не нужно»: проверять нечего');
    // Без await между проверкой и записью о запуске: два быстрых нажатия не открывают две пробы.
    if (this.isProbing(project.id)) throw new Error('Проба идёт');
    this.probeStarting.add(project.id);
    const run: ProbeRun = { projectId: project.id, repos: project.repos, where: new Map(caps.map((c) => [c.id, main])), reported: false };
    try {
      const id = await this.launch({ cwd: main, addDirs: project.repos.filter((r) => r !== main), prompt: probePrompt(caps, main) }, (sessionId) => this.probes.set(sessionId, run));
      this.notes.delete(project.id);
      if (this.gone.has(id)) this.sessionEnded(id);
      return id;
    } finally {
      this.probeStarting.delete(project.id);
      this.deps.changed(project.id);
    }
  }

  /** «Исправить»: одна сессия настройки на проект; пока она жива, нажатие переходит на неё (D-57). */
  async fix(projectId: unknown, capability: unknown, repo: unknown): Promise<string> {
    const project = await this.deps.service.project(projectId);
    if (typeof capability !== 'string' || typeof repo !== 'string') throw new Error('Некорректные аргументы исправления');
    const cap = capabilityById(capability);
    if (!cap || !project.repos.includes(repo)) throw new Error('Некорректные аргументы исправления');
    const live = this.fixSessionOf(project.id);
    if (live !== null) {
      try {
        await this.deps.reveal(live);
        return live;
      } catch {
        // вкладки уже нет: окно могло устареть - открывается новая
        this.fixes.delete(live);
      }
    }
    const off = await this.deps.unavailable();
    if (off) throw new Error(off);
    // Без await между проверкой и записью о запуске: два быстрых нажатия не открывают две вкладки настройки.
    const pending = this.fixStarting.get(project.id) ?? this.fixSessionOf(project.id);
    if (pending !== null) {
      const id = await pending;
      await this.deps.reveal(id);
      return id;
    }
    const task = this.launch({ cwd: repo, addDirs: project.repos.filter((r) => r !== repo), prompt: fixPrompt(cap, repo) }, (sessionId) => this.fixes.set(sessionId, { projectId: project.id, repo }));
    this.fixStarting.set(project.id, task);
    try {
      const id = await task;
      if (this.gone.has(id)) this.sessionEnded(id);
      return id;
    } finally {
      this.fixStarting.delete(project.id);
      this.deps.changed(project.id);
    }
  }

  /** Вкладка закрыта: проба прервана, если итога не было (FR-20006); вкладка настройки больше не держит проект (D-57). */
  sessionEnded(sessionId: string): void {
    this.gone.add(sessionId);
    const fix = this.fixes.get(sessionId);
    if (fix) {
      this.fixes.delete(sessionId);
      this.deps.changed(fix.projectId);
    }
    const run = this.probes.get(sessionId);
    if (!run) return;
    this.probes.delete(sessionId);
    if (!run.reported) this.notes.set(run.projectId, 'Проба прервана: вкладку закрыли до итога. Прежние исходы на месте.');
    this.deps.changed(run.projectId);
  }

  /** Инструменты вкладки: чужой сессии и вызову без сессии не отдаётся ничего. */
  async tools(sessionId: string | undefined): Promise<AgentToolSpec[]> {
    if (sessionId === undefined) return [];
    await Promise.allSettled([...this.launches]);
    if (this.isProbe(sessionId)) return [reportPassportTool()];
    const fix = this.fixes.get(sessionId);
    if (!fix) return [];
    const project = await this.deps.service.project(fix.projectId);
    return [listPassportItemsTool(), closePassportItemTool(project.repos)];
  }

  async call(name: string, input: unknown, sessionId: string): Promise<AgentToolResult> {
    try {
      if (name === REPORT_PASSPORT_TOOL) return { text: await this.report(sessionId, input) };
      if (name === LIST_PASSPORT_ITEMS_TOOL) return { text: await this.items(sessionId) };
      if (name === CLOSE_PASSPORT_ITEM_TOOL) return { text: await this.close(sessionId, input) };
      throw new Error(`инструмента ${name} нет`);
    } catch (error) {
      return { text: messageOf(error), isError: true };
    }
  }

  /** report_passport: исходы применяются целиком одним вызовом либо не применяются (FR-20006). */
  async report(sessionId: string, value: unknown): Promise<string> {
    const { service, fs } = this.deps;
    const run = this.probes.get(sessionId);
    if (!run) throw new Error('Эта сессия не ведёт пробу паспорта');
    if (run.reported) throw new Error('Итог пробы уже сдан');
    const items = validateProbeReport(value, [...run.where.keys()]);
    if (typeof items === 'string') throw new Error(items);
    run.reported = true;
    const counts = { found: 0, invented: 0, unknown: 0 };
    try {
      const byRepo = new Map<string, Record<string, ProbeEntry>>();
      for (const item of items) {
        const repo = run.where.get(item.id) as string;
        const outcomes = byRepo.get(repo) ?? {};
        const outcome = await probeOutcome(fs, item, run.repos);
        counts[outcome]++;
        outcomes[item.id] = { outcome, answer: item.answer, source: item.source };
        byRepo.set(repo, outcomes);
      }
      const at = new Date().toISOString();
      // Новая проба проверила все способности задания и переоткрывает их закрытия в сессиях во всех репозиториях проекта (D-56).
      const asked = [...run.where.keys()];
      const reopen = (s: PassportState): void => {
        for (const id of asked) delete s.closed[id];
      };
      for (const [repo, outcomes] of byRepo) {
        await service.write(repo, (s) => {
          s.probe = { at, outcomes };
          reopen(s);
        });
      }
      for (const repo of run.repos) {
        if (byRepo.has(repo)) continue;
        const { closed } = (await loadState(fs, repo)).state;
        if (asked.some((id) => id in closed)) await service.write(repo, reopen);
      }
    } catch (error) {
      run.reported = false;
      throw error;
    }
    this.deps.changed(run.projectId);
    return `Исходы записаны: нашёл с источником ${counts.found}, выдумывает ${counts.invented}, не знает ${counts.unknown}. Скажи человеку, что проба закончена, и вкладку можно закрыть.`;
  }

  private async fixContext(sessionId: string): Promise<{ project: PassportProject; fix: FixRun; tree: string; dirOf: (repo: string) => string }> {
    const fix = this.fixes.get(sessionId);
    if (!fix) throw new Error('Эта сессия не ведёт настройку паспорта');
    const project = await this.deps.service.project(fix.projectId);
    const tree = await this.deps.tree(sessionId, fix.repo);
    // Дерево сессии - только у репозитория строки: worktree уходит из одного репозитория.
    return { project, fix, tree, dirOf: (repo) => (repo === fix.repo ? tree : repo) };
  }

  /** list_passport_items: всё, что считает точка, по дереву сессии (D-54, D-55); пропуски человека не хранятся (D-54). */
  async items(sessionId: string): Promise<string> {
    const { project, tree, dirOf } = await this.fixContext(sessionId);
    const view = await this.deps.service.compute(project, dirOf);
    const main = view.mainRepo;
    const notes: string[] = [];
    if (project.repos.length > 1 && !main) notes.push('Главный репозиторий не отмечен: проектные способности не проверяются. Скажи человеку отметить главный в окне «Паспорт проекта».');
    for (const problem of view.problems) notes.push(`${problem}. Скажи человеку исправить файл: пока он повреждён, состояние не читается и не пишется.`);
    if (this.isProbing(project.id)) notes.push('Идёт проба проекта: закрытие пунктов отказывает до её итога.');
    const items = view.capabilities
      .filter((c) => c.gap)
      .map((c) => ({ id: c.id, name: c.name, question: c.question, repo: c.repo, reasons: c.reasons, semantic: c.semantic, closable: true }));
    const pointers = view.repos
      .filter((r) => r.pointerOk === false)
      .map((r) => ({ repo: r.repo, closable: false, text: `в ${PASSPORT_DIR}/${INDEX_FILE} нет ссылки на ${INDEX_FILE} главного репозитория ${main}: поправь файл, пункт закроется проверкой файлов` }));
    if (!items.length && !pointers.length) return ['Открытых пунктов нет.', ...notes].join('\n');
    return JSON.stringify({ tree, items, pointers, notes }, null, 2);
  }

  /** close_passport_item: закрытие после согласия человека словами; любая неудача - отказ с причиной и ничего не записано (D-55, D-56). */
  async close(sessionId: string, value: unknown): Promise<string> {
    const { service, fs } = this.deps;
    const { project, tree, dirOf } = await this.fixContext(sessionId);
    const valid = validateCloseItem(value, project.repos);
    if (typeof valid === 'string') throw new Error(valid);
    const cap = capabilityById(valid.id);
    if (!cap) throw new Error(`способности ${valid.id} нет`);
    const main = await service.mainOf(project);
    if (main && (await loadState(fs, main)).state.notNeeded.includes(cap.id)) throw new Error('Способность снята «Не нужно»: вернуть её может только человек кнопкой «Нужно» в окне');
    if (cap.group !== 'tech') {
      if (!main) throw new Error(NEED_MAIN_TEXT);
      if (valid.repo !== main) throw new Error(`${cap.id} проверяется в главном репозитории ${main}`);
    }
    if (this.isProbing(project.id)) throw new Error('Идёт проба проекта: закрой пункт после её итога');
    const row = (await service.compute(project, dirOf)).capabilities.find((c) => c.id === cap.id && c.repo === valid.repo);
    if (!row) throw new Error(`${cap.id} в репозитории ${valid.repo} не проверяется`);
    if (row.closed) throw new Error('Пункт уже закрыт');
    if (!row.gap) throw new Error('У пункта нет пробела: закрывать нечего');
    // Файл - дерева сессии, состояние - рабочей копии (D-59); полный перечень причин, без послабления D-53.
    const file = await capabilityFile(fs, dirOf(valid.repo), cap, (await loadState(fs, valid.repo)).state);
    if (file.all.length || file.hash === null) throw new Error(`У файла ${PASSPORT_DIR}/${cap.file} пробел: ${file.all.map((r) => REASON_TEXT[r]).join(', ')}. Поправь файл и вызови снова`);
    if (!(await sourceResolves(fs, valid.source, project.repos.map(dirOf)))) {
      throw new Error(`Источник ${valid.source} не найден в дереве ${tree}: путь от корня репозитория, строка не за концом файла`);
    }
    const entry: ClosedEntry = { hash: file.hash, answer: valid.answer, source: valid.source, at: new Date().toISOString() };
    await service.write(valid.repo, (s) => {
      s.closed[cap.id] = entry;
    });
    this.deps.changed(project.id);
    const left = (await service.compute(project, dirOf)).count;
    return `Пункт «${cap.name}» закрыт: отметка с хешем файла записана в ${valid.repo}/${PASSPORT_DIR}/${STATE_FILE} рабочей копии (в PR она не едет). Окно и точка засчитают закрытие, когда файл ${PASSPORT_DIR}/${cap.file} в рабочей копии совпадёт с файлом этого дерева (после слияния). Открытых пунктов: ${left}. Вызови ${LIST_PASSPORT_ITEMS_TOOL} и предложи человеку следующий.`;
  }
}
