import type { PluginContext, PluginModule, Provider, Remote, Subscription } from '@cyborg-harness/contracts';
import type { ProjectBadge, ProjectBadges, ProjectFile, ProjectInfo, ProjectSettingsV12, ProjectsChange, ProjectsV11, SettingsChoices, SettingsSection, SettingsValues } from '@cyborg-plugins/contracts';
import { isInside, isPlainPath, problemFromRefusal, readProjects, sectionProblem, validateProjectsState, type Project, type ProjectsProblem } from './model.ts';
import { mainRepoOf, OWNER_KEYS, projectFileOf, readProjectFile, SETTINGS_KEYS, sharedMains, stable, withFileFields, writeProjectFile, type ProjectFileRead } from './project-file.ts';
import { treeRoots } from './roots.ts';
import { projectsProblemText } from './text.ts';

// Плагин projects: проекты воркспейса (набор локальных репозиториев под одним именем), выбранный проект, выбор каталога и корни для остальных плагинов.
// Данные: раздел config `settings.projects` (слой воркспейса, `items`) и раздел state (`lastProjectId`). Прежний ProjectStore ai-cyborg (файл, замок, копия .corrupt)
// ушёл в ядро: файл воркспейса читает и пишет оно, плагин только отвечает за свой раздел.
// Общее для команды лежит в репозитории, `<главный репозиторий>/.cyborg/project.json` (project-file.ts): годный файл перекрывает запись воркспейса, пишется он только по действию человека.
// Отметка главного репозитория - раздел state (`mains`), в репозиторий она не пишется.
// Каналы владельца ai-cyborg -> команды: dialog:pickDir -> projects.pick-dir, projects:load -> projects.load, projects:problem -> projects.problem,
// projects:save -> projects.save, project:selected -> projects.select (и члены контракта cyborg.projects: selected, hasSelected, onChange).

/** Соответствие каналов владельца командам плагина; тест соответствия сверяет его с манифестом и проверяет ответы. */
export const CHANNELS = {
  'dialog:pickDir': 'projects.pick-dir',
  'projects:load': 'projects.load',
  'projects:problem': 'projects.problem',
  'projects:save': 'projects.save',
  'project:selected': 'projects.select',
} as const;

/** Что вид получает от `projects.load` и после `projects.save`. */
export interface LoadReply {
  readonly projects: ProjectInfo[];
  readonly lastProjectId: string | null;
  readonly problem: ProblemReply | null;
}

export interface ProblemReply extends ProjectsProblem {
  readonly text: string;
}

/** Что форма свойств получает от `projects.form`. */
export interface FormReply {
  readonly project: ProjectInfo | null;
  readonly state: { readonly projects: ProjectInfo[]; readonly lastProjectId: string | null };
  readonly sections: readonly { readonly provider: string; readonly section: SettingsSection; readonly values: SettingsValues }[];
  readonly problem: ProblemReply | null;
}

type Settings = Remote<ProjectSettingsV12>;
interface Loaded {
  readonly provider: Provider<Settings>;
  readonly section: SettingsSection;
}

const info = (p: Project): ProjectInfo => ({ id: p.id, name: p.name, description: p.description, repos: [...p.repos] });
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const plugin: PluginModule = {
  config: { defaults: { items: [] } },
  state: { defaults: { lastProjectId: null } },
  activate(ctx: PluginContext) {
    const { config: maybeConfig, state: maybeState } = ctx;
    if (!maybeConfig || !maybeState) throw new Error('нет разделов config и state: проверьте манифест');
    const config = maybeConfig;
    const state = maybeState;

    let projects: Project[] = readProjects(config.get());
    let selectedId: string | null = null;
    const savedLast = state.get().lastProjectId;
    if (typeof savedLast === 'string' && projects.some((p) => p.id === savedLast)) selectedId = savedLast;
    /** Отметки главного репозитория: id проекта - путь. Ставит человек (команда `projects.set-main`), хранит только этот плагин. */
    const savedMains = state.get().mains;
    const mains: Record<string, string> = Object.fromEntries(Object.entries(isRecord(savedMains) ? savedMains : {}).filter((e): e is [string, string] => typeof e[1] === 'string'));
    /** Негодные файлы проектов последнего чтения и причины, уже названные в журнале. */
    let fileProblems: string[] = [];
    const warned = new Set<string>();
    /** Каталоги, выбранные человеком в диалоге в этом запуске: доступны остальным плагинам до сохранения проекта. */
    const picked = new Set<string>();
    let rejected: string[] = [];
    let problem: ProjectsProblem | null = null;
    /** Раздел в файле воркспейса не в форме: пока так, `config` не переписывается (FR-1026). */
    let invalid: ProjectsProblem | null = null;
    const checkSection = (value: unknown): void => {
      const detail = sectionProblem(value);
      if (detail !== null && detail !== invalid?.detail) ctx.log(`перечень проектов в файле воркспейса не в форме: ${detail}`, 'warn');
      invalid = detail === null ? null : { kind: 'invalid', detail };
    };
    checkSection(config.get());
    const listeners = new Set<(change: ProjectsChange) => void>();

    const emit = (change: ProjectsChange): void => {
      for (const listener of [...listeners]) {
        try {
          listener(change);
        } catch (error) {
          ctx.log(`слушатель projects.onChange: ${messageOf(error)}`, 'warn');
        }
      }
    };
    const tell = (): void => void ctx.views.channel('projects').post({ changed: true }).catch(() => undefined);

    const currentProblem = (): ProblemReply | null => {
      const found: ProjectsProblem | null =
        invalid ??
        problem ??
        (rejected.length > 0 ? { kind: 'roots', detail: `ядро не приняло каталоги как корни: ${rejected.join(', ')}; выберите каталог кнопкой «Папка…», чтобы подтвердить его` } : null) ??
        (fileProblems.length > 0 ? { kind: 'file', detail: fileProblems.join('; ') } : null);
      return found && { ...found, text: projectsProblemText(found, null) };
    };

    const noteProblem = (text: string): void => {
      if (warned.has(text)) return;
      warned.add(text);
      ctx.log(`${text}: проект взят из файла воркспейса`, 'warn');
    };

    /** Проекты с действующими значениями: имя и описание годного файла проекта поверх записи воркспейса. Файл читается при каждом обращении: его меняет и git. */
    async function effective(): Promise<Project[]> {
      const records = projects;
      const shared = sharedMains(records, mains);
      const problems: string[] = [];
      const out = await Promise.all(
        records.map(async (p) => {
          const main = mainRepoOf(p, mains);
          // Не принятый корнем каталог плагину закрыт: читать его - только копить отказы в журнале.
          if (main === null || shared.has(main) || rejected.includes(main)) return p;
          const read = await readProjectFile(ctx.os.fs, main);
          if (read.kind === 'problem') {
            problems.push(read.problem);
            noteProblem(read.problem);
            return p;
          }
          return read.kind === 'ok' ? withFileFields(p, read.data) : p;
        }),
      );
      fileProblems = problems;
      return out;
    }

    const snapshot = async (): Promise<LoadReply> => {
      const list = await effective();
      return { projects: list.map(info), lastProjectId: selectedId, problem: currentProblem() };
    };

    /** Запись файлов проектов по одной: два вызова не теряют правку друг друга. */
    let queue: Promise<unknown> = Promise.resolve();
    const inTurn = <T>(task: () => Promise<T>): Promise<T> => {
      const result = queue.then(task, task);
      queue = result.catch(() => undefined);
      return result;
    };

    /** Корни всех проектов и выбранные каталоги - ядру: область `workspace` для остальных плагинов. Негодный корень не лишает остальные. */
    async function publishRoots(): Promise<void> {
      const security = ctx.os.security;
      if (!security) return;
      const wanted = [...new Set([...projects.flatMap((p) => p.repos), ...picked])];
      try {
        await security.setRoots(wanted);
        rejected = [];
        return;
      } catch {
        // Один корень не принят (не каталог, назван только в файле воркспейса): принимаем по одному, чтобы он не закрыл остальные.
      }
      const accepted: string[] = [];
      rejected = [];
      for (const root of wanted) {
        try {
          await security.setRoots([root]);
          accepted.push(root);
        } catch {
          rejected.push(root);
        }
      }
      await security.setRoots(accepted);
    }

    /** Физический путь (FR-5007): git и Claude Code называют репозиторий им; нет каталога или путь вне областей - остаётся как задан. */
    const canonical = async (dir: string): Promise<string> => {
      try {
        return await ctx.os.fs.realpath(dir);
      } catch {
        return dir;
      }
    };

    const diff = (prev: readonly Project[], next: readonly Project[]): ProjectsChange[] => {
      const before = new Map(prev.map((p) => [p.id, p]));
      const after = new Map(next.map((p) => [p.id, p]));
      const out: ProjectsChange[] = [];
      for (const p of next) {
        const old = before.get(p.id);
        if (!old) out.push({ type: 'added', projectId: p.id });
        else if (JSON.stringify(old) !== JSON.stringify(p)) out.push({ type: 'updated', projectId: p.id });
      }
      for (const p of prev) if (!after.has(p.id)) out.push({ type: 'removed', projectId: p.id });
      return out;
    };

    const persist = async (what: string): Promise<void> => {
      try {
        await state.set('workspace', { lastProjectId: selectedId, ...(Object.keys(mains).length > 0 && { mains: { ...mains } }) });
      } catch (error) {
        ctx.log(`${what}: ${messageOf(error)}`, 'warn');
      }
    };

    const setSelected = async (id: string | null): Promise<void> => {
      if (id === selectedId) return;
      selectedId = id;
      await persist('выбранный проект не записан');
      emit({ type: 'selected', projectId: id });
    };

    // Раздел поменяли извне (правка файла воркспейса): перечень и корни пересчитываются, окно не падает.
    ctx.subscriptions.add(
      config.onChange((value) => {
        const was = invalid?.detail;
        checkSection(value);
        const next = readProjects(value);
        const changes = diff(projects, next);
        if (changes.length === 0) {
          if (invalid?.detail !== was) tell();
          return;
        }
        projects = next;
        if (selectedId !== null && !projects.some((p) => p.id === selectedId)) void setSelected(null);
        void publishRoots().catch((error: unknown) => ctx.log(`корни не переданы ядру: ${messageOf(error)}`, 'warn'));
        for (const change of changes) emit(change);
        tell();
      }),
    );

    /** Поставщики секций формы свойств (`cyborg.project-settings`): описание берётся при каждом обращении, поставщик мог появиться позже. */
    async function sections(): Promise<Loaded[]> {
      const out: Loaded[] = [];
      // fileFields есть не у всех поставщиков (1.1): перед вызовом проверяется.
      for (const provider of ctx.contracts.all('cyborg.project-settings', 1) as unknown as readonly Provider<Settings>[]) {
        try {
          out.push({ provider, section: await provider.impl.section() });
        } catch (error) {
          ctx.log(`секция ${provider.pluginId} не отвечает: ${messageOf(error)}`, 'warn');
        }
      }
      return out.sort((a, b) => (a.section.order ?? 1000) - (b.section.order ?? 1000) || a.section.id.localeCompare(b.section.id));
    }

    /** Общие для команды значения секций проекта - ключи файла проекта. `given` - значения из формы; секции, которых там нет, спрашиваются у поставщика. */
    async function fileFields(projectId: string, loaded: readonly Loaded[], given: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
      const out: Record<string, unknown> = {};
      for (const { provider, section } of loaded) {
        if (typeof provider.impl.fileFields !== 'function') continue;
        try {
          const edited = given[section.id];
          const fields = await provider.impl.fileFields(isRecord(edited) ? edited : await provider.impl.load(projectId));
          for (const key of SETTINGS_KEYS) if (fields[key] !== undefined) out[key] = fields[key];
        } catch (error) {
          ctx.log(`общие значения секции ${section.id}: ${messageOf(error)}`, 'warn');
        }
      }
      return out;
    }

    const putFields = (data: Record<string, unknown>, fields: Readonly<Record<string, unknown>>): void => {
      for (const [key, value] of Object.entries(fields)) {
        if (value === null) delete data[key];
        else data[key] = value;
      }
    };

    /**
     * Общие поля уходят в файл проекта только при изменении против действующих значений: выбор проекта его не создаёт и не трогает, новый проект файл получает.
     * Негодный файл не затирается; общий главный репозиторий нескольких проектов не пишется. Отказы записи возвращаются строками.
     */
    async function syncFiles(next: readonly Project[], before: readonly Project[], fields: ReadonlyMap<string, { was: Record<string, unknown>; now: Record<string, unknown> }>): Promise<string[]> {
      const errors: string[] = [];
      const shared = sharedMains(next, mains);
      for (const p of next) {
        const main = mainRepoOf(p, mains);
        if (main === null || shared.has(main)) continue;
        if (rejected.includes(main)) {
          ctx.log(`репозиторий ${main} не принят корнем: файл проекта «${p.name}» не записан`, 'warn');
          continue;
        }
        const read: ProjectFileRead = await readProjectFile(ctx.os.fs, main);
        if (read.kind === 'problem') {
          noteProblem(read.problem);
          continue;
        }
        const old = before.find((x) => x.id === p.id);
        const known = old ?? (read.kind === 'ok' ? withFileFields(p, read.data) : undefined);
        const now = fields.get(p.id)?.now ?? {};
        const fieldsChanged = old
          ? stable(fields.get(p.id)?.was ?? {}) !== stable(now)
          : read.kind === 'ok' && Object.entries(now).some(([k, v]) => read.data[k] !== undefined && stable(read.data[k]) !== stable(v));
        if (known && known.name === p.name && known.description === p.description && !fieldsChanged) continue;
        try {
          await ctx.os.fs.stat(main);
        } catch {
          ctx.log(`репозиторий ${main} не найден: файл проекта «${p.name}» не записан`, 'warn');
          continue;
        }
        try {
          await inTurn(() =>
            writeProjectFile(ctx.os.fs, main, (data) => {
              data.name = p.name;
              data.description = p.description;
              putFields(data, now);
            }),
          );
        } catch (error) {
          errors.push(`проект «${p.name}»: ${messageOf(error)}`);
        }
      }
      return errors;
    }

    /** projects:save: проверка проекта и секций, запись в слой воркспейса, корни ядру, сохранение секций, файлы проектов, события. */
    async function save(raw: unknown): Promise<LoadReply> {
      if (invalid) throw new Error(projectsProblemText(invalid, null));
      const checked = validateProjectsState(raw);
      if (!checked.ok) throw new Error(checked.error);
      const settings = isRecord(raw) && isRecord(raw.settings) ? raw.settings : {};
      const known = new Set(projects.flatMap((p) => p.repos));
      const next: Project[] = [];
      for (const p of checked.state.projects) next.push({ ...p, repos: [...new Set(await Promise.all(p.repos.map((r) => (known.has(r) ? r : canonical(r)))))] });

      const loaded = await sections();
      const errors: string[] = [];
      for (const p of next) {
        const bySection = isRecord(settings[p.id]) ? settings[p.id] : {};
        for (const { provider, section } of loaded) {
          const values = (bySection as Record<string, unknown>)[section.id];
          if (values === undefined) continue;
          if (!isRecord(values)) {
            errors.push(`${section.title}: значения не объект`);
            continue;
          }
          try {
            for (const e of await provider.impl.validate(p.id, values)) errors.push(`${section.title}: ${e}`);
          } catch (error) {
            errors.push(`${section.title}: проверка не удалась (${messageOf(error)})`);
          }
        }
      }
      if (errors.length > 0) throw new Error(errors.join('; '));

      // Действующие значения до записи: с ними сравнивается новое, чтобы файл проекта менялся только при изменении.
      const before = await effective();
      const fields = new Map<string, { was: Record<string, unknown>; now: Record<string, unknown> }>();
      for (const p of next) {
        const given = isRecord(settings[p.id]) ? (settings[p.id] as Record<string, unknown>) : {};
        const was = before.some((x) => x.id === p.id) ? await fileFields(p.id, loaded) : {};
        const edited = Object.keys(given).length > 0;
        fields.set(p.id, { was, now: edited || !before.some((x) => x.id === p.id) ? { ...was, ...(await fileFields(p.id, loaded, given)) } : was });
      }

      const prev = projects;
      projects = next;
      try {
        await config.set('workspace', { items: next.map(info) });
      } catch (error) {
        projects = prev;
        problem = problemFromRefusal(messageOf(error));
        throw new Error(projectsProblemText(problem, null));
      }
      problem = null;
      const last = checked.state.lastProjectId;
      await publishRoots();

      const saveErrors: string[] = [];
      for (const p of next) {
        const bySection = isRecord(settings[p.id]) ? settings[p.id] : {};
        for (const { provider, section } of loaded) {
          const values = (bySection as Record<string, unknown>)[section.id];
          if (!isRecord(values)) continue;
          try {
            await provider.impl.save(p.id, values);
          } catch (error) {
            saveErrors.push(`${section.title}: ${messageOf(error)}`);
          }
        }
      }
      const fileErrors = await syncFiles(next, before, fields);
      const gone = Object.keys(mains).filter((id) => !next.some((p) => p.id === id));
      for (const id of gone) delete mains[id];
      if (gone.length > 0) await persist('отметки удалённых проектов не убраны');
      for (const change of diff(before, next)) emit(change);
      await setSelected(last !== null && next.some((p) => p.id === last) ? last : null);
      tell();
      if (saveErrors.length > 0) throw new Error(`Проект сохранён, но секции не записаны: ${saveErrors.join('; ')}`);
      if (fileErrors.length > 0) throw new Error(`Файл проекта не записан (${fileErrors.join('; ')}); перечень проектов сохранён в файле воркспейса`);
      return snapshot();
    }

    /** `cyborg.projects.projectFile`: разделы файла проекта главного репозитория; общие значения секций - только у репозитория одного проекта. */
    async function projectFile(projectId: string): Promise<ProjectFile> {
      const found = projects.find((p) => p.id === projectId);
      const main = found ? mainRepoOf(found, mains) : null;
      if (main === null) return { file: null, shared: false };
      if (rejected.includes(main)) return { file: projectFileOf(main), shared: false };
      const shared = sharedMains(projects, mains).has(main);
      const read = await readProjectFile(ctx.os.fs, main);
      const keys = shared ? OWNER_KEYS : [...SETTINGS_KEYS, ...OWNER_KEYS];
      const sections = read.kind === 'ok' ? Object.fromEntries(keys.flatMap((k) => (read.data[k] === undefined ? [] : [[k, read.data[k]]]))) : {};
      return { file: projectFileOf(main), shared, ...sections, ...(read.kind === 'problem' && { problem: read.problem }) };
    }

    /** `cyborg.projects.writeProjectFile`: разделы `commands` и `actions` пишет их плагин по действию человека; новый файл получает и общие поля проекта. */
    async function writeSections(projectId: string, patch: unknown): Promise<void> {
      if (!isRecord(patch)) throw new Error('writeProjectFile: нужен объект разделов');
      const extra = Object.keys(patch).filter((k) => !(OWNER_KEYS as readonly string[]).includes(k));
      if (extra.length > 0) throw new Error(`writeProjectFile: пишутся только разделы ${OWNER_KEYS.join(' и ')}, получено ${extra.join(', ')}`);
      const found = (await effective()).find((p) => p.id === projectId);
      if (!found) throw new Error(`Проекта нет: ${projectId}`);
      const main = mainRepoOf(found, mains);
      if (main === null) throw new Error(`У проекта «${found.name}» нет репозитория: файл проекта некуда записать`);
      if (rejected.includes(main)) throw new Error(`Репозиторий ${main} не принят ядром как корень: выберите его кнопкой «Папка…» в свойствах проекта`);
      const common = await fileFields(projectId, await sections());
      await inTurn(() =>
        writeProjectFile(ctx.os.fs, main, (data) => {
          if (data.name === undefined) {
            data.name = found.name;
            data.description = found.description;
            putFields(data, common);
          }
          putFields(data, patch);
        }),
      );
    }

    const provide: ProjectsV11 = {
      list: async () => (await effective()).map(info),
      selected: async () => {
        const found = (await effective()).find((p) => p.id === selectedId);
        return found ? info(found) : null;
      },
      hasSelected: async () => selectedId !== null,
      roots: async (request) => {
        const owner =
          (request.projectId === undefined ? undefined : projects.find((p) => p.id === request.projectId)) ??
          projects.find((p) => p.repos.some((r) => isInside(request.repo, r))) ??
          projects.find((p) => p.id === selectedId);
        return treeRoots({ repo: request.repo, root: request.root, repos: owner?.repos ?? [request.repo] });
      },
      onChange: (listener): Subscription => {
        listeners.add(listener);
        return { dispose: () => void listeners.delete(listener) };
      },
      mainRepo: async (projectId) => {
        const found = projects.find((p) => p.id === projectId);
        return found ? mainRepoOf(found, mains) : null;
      },
      markedRepo: async (projectId) => {
        const mark = Object.hasOwn(mains, projectId) ? mains[projectId] : undefined;
        return mark !== undefined && projects.some((p) => p.id === projectId && p.repos.includes(mark)) ? mark : null;
      },
      projectFile,
      writeProjectFile: writeSections,
    };
    ctx.subscriptions.add(ctx.contracts.provide('cyborg.projects', '1.1', provide));

    const reg = (name: string, handler: (...args: unknown[]) => unknown): void => void ctx.subscriptions.add(ctx.commands.register(name, handler));
    const str = (v: unknown, what: string): string => {
      if (typeof v !== 'string') throw new Error(`${what}: нужна строка`);
      return v;
    };

    // dialog:pickDir. Диалог показывает ядро; выбор человека становится областью granted, и каталог сразу уходит остальным плагинам как корень (до сохранения проекта).
    reg('projects.pick-dir', async () => {
      const chosen = await ctx.os.dialog.open({ title: 'Каталог репозитория', directory: true });
      const dir = chosen.find(isPlainPath);
      if (dir === undefined) return null;
      const real = await canonical(dir);
      picked.add(real);
      await publishRoots();
      return real;
    });
    reg('projects.load', () => snapshot());
    reg('projects.problem', () => currentProblem());
    reg('projects.save', (raw) => save(raw));
    reg('projects.select', async (id) => {
      const target = str(id, 'projects.select');
      if (target !== '' && !projects.some((p) => p.id === target)) throw new Error(`Проекта нет: ${target}`);
      await setSelected(target === '' ? null : target);
      tell();
      return selectedId;
    });
    reg('projects.remove', async (id) => {
      const target = str(id, 'projects.remove');
      if (!projects.some((p) => p.id === target)) throw new Error(`Проекта нет: ${target}`);
      // Действующие значения, а не записи: иначе устаревшее имя из записи вернулось бы в файл проекта соседа по списку.
      const rest = (await effective()).filter((p) => p.id !== target);
      return save({ projects: rest.map(info), lastProjectId: selectedId === target ? null : selectedId });
    });
    // Главный репозиторий проекта (в нём лежит `.cyborg/`): отметку ставит человек, её окно - у паспорта проекта. Пустая строка снимает отметку. В репозиторий ничего не пишется.
    reg('projects.set-main', async (id, repo) => {
      const target = str(id, 'projects.set-main');
      const wanted = str(repo, 'projects.set-main');
      const found = projects.find((p) => p.id === target);
      if (!found) throw new Error(`Проекта нет: ${target}`);
      if (wanted !== '' && !found.repos.includes(wanted)) throw new Error(`Репозитория нет в проекте «${found.name}»: ${wanted}`);
      const before = mainRepoOf(found, mains);
      if (wanted === '') delete mains[target];
      else mains[target] = wanted;
      await persist('отметка главного репозитория не записана');
      if (mainRepoOf(found, mains) !== before) {
        emit({ type: 'updated', projectId: target });
        tell();
      }
      return mainRepoOf(found, mains);
    });
    /** Секция формы -> её поставщик: по последнему открытию формы, без повторного опроса всех секций. */
    const owners = new Map<string, Provider<Settings>>();
    reg('projects.choices', async (projectId, sectionId, fieldId, repos): Promise<SettingsChoices | null> => {
      const provider = owners.get(str(sectionId, 'projects.choices'));
      const field = str(fieldId, 'projects.choices');
      // choices есть не у всех поставщиков (1.2).
      if (!provider || typeof provider.impl.choices !== 'function') return null;
      const draft = { repos: Array.isArray(repos) ? repos.filter(isPlainPath) : [] };
      try {
        return await provider.impl.choices(str(projectId, 'projects.choices') || null, field, draft);
      } catch (error) {
        ctx.log(`варианты секции ${String(sectionId)}: ${messageOf(error)}`, 'warn');
        return { options: [], error: messageOf(error) };
      }
    });
    reg('projects.form', async (id) => {
      const target = id === undefined ? undefined : str(id, 'projects.form');
      const list = await effective();
      const found = target === undefined ? undefined : list.find((p) => p.id === target);
      if (target !== undefined && !found) throw new Error(`Проекта нет: ${target}`);
      const loaded = await sections();
      const out: FormReply['sections'][number][] = [];
      for (const { provider, section } of loaded) {
        let values: SettingsValues = {};
        try {
          values = await provider.impl.load(found?.id ?? null);
        } catch (error) {
          ctx.log(`значения секции ${section.id}: ${messageOf(error)}`, 'warn');
        }
        owners.set(section.id, provider);
        out.push({ provider: provider.pluginId, section, values });
      }
      const reply: FormReply = { project: found ? info(found) : null, state: { projects: list.map(info), lastProjectId: selectedId }, sections: out, problem: currentProblem() };
      return reply;
    });
    // Значки проекта (`cyborg.project-badge`, паспорт): `projects` только рисует. Поставщик появляется позже этого плагина, поэтому подписка берётся при первом обращении.
    const watched = new Set<string>();
    const badgeProviders = (): readonly Provider<Remote<ProjectBadges>>[] => {
      const found = ctx.contracts.all('cyborg.project-badge', 1);
      for (const provider of found) {
        if (watched.has(provider.pluginId)) continue;
        watched.add(provider.pluginId);
        void provider.impl
          .onChange(() => tell())
          .catch?.((error: unknown) => {
            watched.delete(provider.pluginId);
            ctx.log(`значок ${provider.pluginId}: подписка не взялась (${messageOf(error)})`, 'warn');
          });
      }
      return found;
    };
    reg('projects.badges', async (id) => {
      const target = str(id, 'projects.badges');
      const out: (ProjectBadge & { readonly provider: string })[] = [];
      for (const provider of badgeProviders()) {
        try {
          const badge = await provider.impl.badge(target);
          if (badge) out.push({ ...badge, provider: provider.pluginId });
        } catch (error) {
          ctx.log(`значок ${provider.pluginId}: ${messageOf(error)}`, 'warn');
        }
      }
      return out;
    });
    reg('projects.badge-open', async (provider, id) => {
      const name = str(provider, 'projects.badge-open');
      const found = badgeProviders().find((p) => p.pluginId === name);
      if (!found) throw new Error(`Значка нет: ${name}`);
      await found.impl.open(str(id, 'projects.badge-open'));
    });

    // Меню «Новый проект…» и «Свойства проекта…»: форма - модальное окно плагина; ответ - итог формы.
    const openForm = (projectId?: string): Promise<unknown> =>
      ctx.views.modal('project-form', { title: projectId === undefined ? 'Новый проект' : 'Свойства проекта', data: projectId === undefined ? {} : { projectId }, size: { width: 640, height: 520 }, escape: 'view' });
    reg('projects.new', () => openForm());
    reg('projects.edit', (id) => {
      const target = id === undefined ? selectedId : str(id, 'projects.edit');
      if (target === null || !projects.some((p) => p.id === target)) throw new Error('Проект не выбран');
      return openForm(target);
    });

    return publishRoots().then(
      () => undefined,
      (error: unknown) => {
        ctx.log(`корни не переданы ядру: ${messageOf(error)}`, 'warn');
        return undefined;
      },
    );
  },
};

export default plugin;
