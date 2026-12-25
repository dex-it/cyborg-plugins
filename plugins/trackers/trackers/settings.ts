import type { Subscription } from '@cyborg-harness/contracts';
import type { ProjectSettingsV12, SettingsChoices, SettingsSection, SettingsValues } from '@cyborg-plugins/contracts';
import type { AuthState, TrackersStatus } from './cli.ts';
import type { JiraProjectsResult, JiraStatus, JiraSuggestion } from './jira-cli.ts';
import { MAX_JIRA_PROJECTS, PROJECT_KEY } from './jira-keys.ts';
import { readJira, validateJira, type JiraSettings } from './jira-settings.ts';
import { validateSettings, type TrackerKind, type TrackerSettings } from './refs.ts';

// Секция «Источники задач» формы свойств проекта (cyborg.project-settings, FR-1009, FR-1010) и хранение флагов: раздел config `settings.trackers.byProject`,
// слой воркспейса: `{ <id проекта>: { github, gitlab, jira?: { enabled, projects } } }`. Jira (M-15, FR-11001, FR-11012) - поля `jira` и `jiraProjects` той же секции и поле `jira` той же записи.
// Прежний общий файл `trackers.json` не читается (решение D-00 о чистом листе).
// Источники и Jira общие для команды: значения файла проекта (`.cyborg/project.json`, его держит `projects`) перекрывают запись воркспейса; в файл их пишет `projects` по `fileFields`.

export const OFF: TrackerSettings = { github: false, gitlab: false };

/** Запись раздела `byProject`: источники и, если задана, Jira проекта. */
export interface StoredSettings extends TrackerSettings {
  readonly jira?: JiraSettings;
}

export const SECTION_ID = 'trackers';

/** Подсказки полей дописываются состоянием входа (`status`): форма берёт описание секции при каждом открытии, значит вход проверяется заново при каждом открытии (FR-1009). */
export function section(hints: Readonly<Record<TrackerKind, string>> & { readonly jira?: string }): SettingsSection {
  return {
    id: SECTION_ID,
    title: 'Источники задач',
    order: 100,
    fields: [
      { id: 'github', kind: 'boolean', label: 'GitHub (gh)', hint: hints.github },
      { id: 'gitlab', kind: 'boolean', label: 'GitLab (glab)', hint: hints.gitlab },
      { id: 'jira', kind: 'boolean', label: 'Jira (jira-cli)', ...(hints.jira !== undefined && { hint: hints.jira }) },
      {
        id: 'jiraProjects',
        kind: 'list',
        label: 'Проекты Jira',
        placeholder: 'DEX, SUP',
        hint: `Ключи проектов через запятую, не больше ${MAX_JIRA_PROJECTS}. Пусто - проект, сохранённый командой jira init`,
        picker: { max: MAX_JIRA_PROJECTS, empty: 'Не выбрано: проект по умолчанию из настроек jira-cli (jira init)', pattern: PROJECT_KEY.source.replace(/^\^|\$$/g, ''), uppercase: true, enabledBy: 'jira' },
      },
    ],
  };
}

function authText(cli: 'gh' | 'glab', auth: AuthState, host?: string): string {
  switch (auth.state) {
    case 'logged-in':
      return `вход выполнен: ${auth.user}`;
    case 'logged-out':
      return `Вход не выполнен. Войдите командой: ${cli === 'gh' ? 'gh auth login' : `glab auth login${host ? ` --hostname ${host}` : ''}`}`;
    case 'missing':
      return `${cli} не установлен`;
    case 'error':
      return `Проверка не удалась: ${auth.message}`;
  }
}

/**
 * Строки состояния источника: на gh одна, на glab - по строке на хост. `enabled` - включён ли источник в форме; `null` - форма его не знает, слова о режиме нет
 * (описание секции не привязано к проекту и к черновику формы).
 */
export function authLines(kind: TrackerKind, enabled: boolean | null, status: TrackersStatus): string[] {
  const mode = enabled === null ? '' : `${enabled ? 'включён' : 'выключен'} · `;
  if (kind === 'github') return [`${mode}${authText('gh', status.github)}`];
  const gitlab = status.gitlab;
  if (gitlab.state === 'hosts') {
    // glab перечисляет и хосты, куда пользователь не входил (gitlab.com по умолчанию) - в диалоге проекта они шум.
    const hosts = gitlab.hosts.filter((h) => h.auth.state !== 'logged-out');
    if (hosts.length) return hosts.map((h) => `${h.host}: ${mode}${authText('glab', h.auth, h.host)}`);
    return [`${mode}${authText('glab', { state: 'logged-out' })}`];
  }
  return [`${mode}${authText('glab', gitlab)}`];
}

export const statusHints = (status: TrackersStatus): Record<TrackerKind, string> => ({
  github: authLines('github', null, status).join('; '),
  gitlab: authLines('gitlab', null, status).join('; '),
});

export const failedHints = (message: string): Record<TrackerKind, string> => ({ github: `Проверка входа не удалась: ${message}`, gitlab: `Проверка входа не удалась: ${message}` });

/** Подсказка поля «Jira»: вход в jira-cli или причина, по которой его нет (с командой, которая исправляет). */
export const jiraHint = (status: JiraStatus): string =>
  status.state === 'ready' ? `вход выполнен: ${status.login || 'jira-cli'}${status.version ? ` (jira-cli ${status.version})` : ''}` : status.message;

/** Откуда берутся варианты поля «Проекты Jira» (FR-11012). */
export interface JiraLists {
  projects(): Promise<JiraProjectsResult>;
  /** Ключи из веток репозиториев; читаются только репозитории сохранённых проектов. */
  suggest(repos: readonly string[]): Promise<readonly JiraSuggestion[]>;
}

/** Варианты выбора проектов Jira: только при принятом входе, иначе причина (FR-11011: лишних попыток с неверным входом нет). */
async function jiraChoices(status: JiraStatus, lists: JiraLists, repos: readonly string[]): Promise<SettingsChoices> {
  if (status.state !== 'ready') return { options: [], error: status.message };
  const found = await lists.projects();
  if (!('projects' in found)) return { options: [], error: found.error };
  const suggested = await lists.suggest(repos).catch(() => []);
  return {
    options: found.projects.map((p) => ({ value: p.key, label: p.name })),
    ...(suggested.length > 0 && { suggestions: { title: 'В ветках репозиториев', items: suggested.map((s) => ({ value: s.key, note: String(s.count) })) } }),
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Значения секции: два булевых поля; лишние ключи отбрасываются, остальное - ошибка. */
export function parseValues(values: SettingsValues): TrackerSettings | null {
  return validateSettings(values);
}

/**
 * Jira из значений секции: полей нет совсем - `undefined` (прежняя Jira остаётся); есть - `jira` булево и `jiraProjects` список ключей по форме (в верхнем регистре, без повторов, до 10);
 * иначе `null`. Поле `jiraProjects` без `jira` берёт признак из `prev`.
 */
export function parseJira(values: SettingsValues, prev?: JiraSettings): JiraSettings | null | undefined {
  if (values.jira === undefined && values.jiraProjects === undefined) return undefined;
  return validateJira({ enabled: values.jira ?? prev?.enabled ?? false, projects: values.jiraProjects ?? prev?.projects ?? [] });
}

export function valueProblems(values: SettingsValues): string[] {
  const problems: string[] = [];
  if (!parseValues(values)) problems.push('Источники задач: «GitHub» и «GitLab» - да или нет');
  if (parseJira(values) === null) problems.push(`Jira: «Jira» - да или нет, «Проекты Jira» - ключи вида DEX через запятую (до ${MAX_JIRA_PROJECTS})`);
  return problems;
}

/** Что лежит в разделе config: негодные записи отбрасываются поштучно, остальные остаются. */
export function readByProject(raw: unknown): Record<string, StoredSettings> {
  const out: Record<string, StoredSettings> = {};
  if (!isRecord(raw)) return out;
  for (const [id, value] of Object.entries(raw)) {
    const flags = validateSettings(value);
    if (!flags) continue;
    const jira = readJira((value as Record<string, unknown>).jira);
    out[id] = jira && keepJira(jira) ? { ...flags, jira } : flags;
  }
  return out;
}

/** Jira в записи хранится, пока она включена или в ней выбраны проекты: выключенная пустая записи не оставляет. */
const keepJira = (jira: JiraSettings | undefined): jira is JiraSettings => jira !== undefined && (jira.enabled || jira.projects.length > 0);

export interface SettingsStore {
  /** Раздел `byProject` в его текущем виде. */
  read(): Record<string, StoredSettings>;
  write(byProject: Record<string, StoredSettings>): Promise<void>;
}

const sameFlags = (a: TrackerSettings, b: TrackerSettings): boolean => a.github === b.github && a.gitlab === b.gitlab;

/** Разделы `trackers` и `jira` файла проекта как они лежат на диске. */
export interface FileSections {
  readonly trackers?: unknown;
  readonly jira?: unknown;
}

/** Поле источников из файла проекта: не обычный объект - поля нет (действует запись воркспейса); в объекте всё, кроме true, - «выключен». */
export function readTrackers(value: unknown): TrackerSettings | null {
  return isRecord(value) ? { github: value.github === true, gitlab: value.gitlab === true } : null;
}

/** Значения секции в ключах файла проекта: выключенная пустая Jira ключа не оставляет. Негодные значения - ничего. */
export function fileFields(values: SettingsValues): Record<string, unknown> {
  const flags = parseValues(values);
  const jira = parseJira(values);
  if (!flags || jira === null) return {};
  return { trackers: { github: flags.github, gitlab: flags.gitlab }, ...(jira !== undefined && { jira: keepJira(jira) ? { enabled: jira.enabled, projects: jira.projects } : null }) };
}

/** Источники проектов: чтение, запись и события; сброс кэша входа при изменении включённых источников (FR-1019). */
export class SourceSettings {
  private readonly listeners = new Set<(projectId: string) => void>();

  private readonly store: SettingsStore;
  private readonly resetAuth: () => void;
  private readonly file: (projectId: string) => Promise<FileSections>;

  /** `file` - разделы файла проекта (`cyborg.projects.projectFile`); без него действует только запись воркспейса. */
  constructor(store: SettingsStore, resetAuth: () => void, file: (projectId: string) => Promise<FileSections> = async () => ({})) {
    this.store = store;
    this.resetAuth = resetAuth;
    this.file = file;
  }

  /** Действующие источники: файл проекта поверх записи воркспейса. */
  async of(projectId: string): Promise<TrackerSettings> {
    const fromFile = readTrackers((await this.file(projectId)).trackers);
    if (fromFile) return fromFile;
    const entry = this.store.read()[projectId];
    return entry ? { github: entry.github, gitlab: entry.gitlab } : OFF;
  }

  /** Действующая Jira проекта; нет ни в файле проекта, ни в записи - `undefined`. */
  async jiraOf(projectId: string): Promise<JiraSettings | undefined> {
    return readJira((await this.file(projectId)).jira) ?? this.store.read()[projectId]?.jira;
  }

  all(): Record<string, StoredSettings> {
    return this.store.read();
  }

  async save(projectId: string, values: SettingsValues): Promise<void> {
    const next = parseValues(values);
    if (!next) throw new Error(valueProblems(values).join('; '));
    const all = { ...this.store.read() };
    const before = all[projectId];
    const prev = await this.of(projectId);
    const parsedJira = parseJira(values, before?.jira);
    if (parsedJira === null) throw new Error(valueProblems(values).join('; '));
    const jira = parsedJira === undefined ? before?.jira : parsedJira;
    if (next.github || next.gitlab || keepJira(jira)) all[projectId] = keepJira(jira) ? { ...next, jira } : next;
    else delete all[projectId];
    await this.store.write(all);
    // Новый проект с выключенными источниками и прочие сохранения без смены источников кэш входа не сбрасывают.
    if (!sameFlags(prev, next)) this.resetAuth();
    this.emit(projectId);
  }

  /** Проект удалён: его источники уходят из раздела; сброс входа, если они были включены. */
  async forget(projectId: string): Promise<void> {
    const all = { ...this.store.read() };
    const prev = all[projectId];
    if (!prev) return;
    delete all[projectId];
    await this.store.write(all);
    if (prev.github || prev.gitlab) this.resetAuth();
    this.emit(projectId);
  }

  onChange(listener: (projectId: string) => void): Subscription {
    this.listeners.add(listener);
    return { dispose: () => void this.listeners.delete(listener) };
  }

  private emit(projectId: string): void {
    for (const l of this.listeners) l(projectId);
  }
}

/** Провайдер `cyborg.project-settings` для `projects`: описание секции со свежим состоянием входа, значения, проверка и запись. */
export function projectSettings(settings: SourceSettings, status: () => Promise<TrackersStatus>, statusWaitMs = 4000, jiraStatus?: () => Promise<JiraStatus>, jiraLists?: JiraLists): ProjectSettingsV12 {
  /** Проверка входа Jira последнего открытия формы: список проектов запрашивается по ней же, без второго `jira me`. */
  let checked: Promise<JiraStatus> | undefined;
  return {
    section: async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let jiraTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const waited = await Promise.race([
          status().then((s) => statusHints(s), (error: unknown) => failedHints(error instanceof Error ? error.message : String(error))),
          new Promise<Record<TrackerKind, string>>((resolve) => {
            timer = setTimeout(() => resolve(failedHints(`нет ответа за ${statusWaitMs / 1000} с`)), statusWaitMs);
          }),
        ]);
        // Jira проверяется тем же сроком: отказ или молчание jira-cli подсказкой поля, а не ошибкой формы.
        checked = jiraStatus?.();
        const jira = checked
          ? await Promise.race([
              checked.then(jiraHint, (error: unknown) => `Проверка не удалась: ${error instanceof Error ? error.message : String(error)}`),
              new Promise<string>((resolve) => {
                jiraTimer = setTimeout(() => resolve(`Проверка не удалась: нет ответа за ${statusWaitMs / 1000} с`), statusWaitMs);
              }),
            ])
          : undefined;
        return section({ ...waited, ...(jira !== undefined && { jira }) });
      } finally {
        clearTimeout(timer);
        clearTimeout(jiraTimer);
      }
    },
    load: async (projectId) => {
      const jira = projectId === null ? undefined : await settings.jiraOf(projectId);
      return { ...(projectId === null ? OFF : await settings.of(projectId)), jira: jira?.enabled ?? false, jiraProjects: [...(jira?.projects ?? [])] };
    },
    fileFields: async (values) => fileFields(values),
    validate: async (_projectId, values) => valueProblems(values),
    save: (projectId, values) => settings.save(projectId, values),
    onChange: (listener) => settings.onChange(listener),
    choices: async (_projectId, fieldId, draft) => {
      if (fieldId !== 'jiraProjects' || !jiraStatus || !jiraLists) return { options: [] };
      try {
        return await jiraChoices(await (checked ?? jiraStatus()), jiraLists, draft.repos);
      } catch (error) {
        return { options: [], error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}
