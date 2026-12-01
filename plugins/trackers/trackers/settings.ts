import type { Subscription } from '@cyborg-harness/contracts';
import type { ProjectSettings, SettingsSection, SettingsValues } from '@cyborg-plugins/contracts';
import type { AuthState, TrackersStatus } from './cli.ts';
import { validateSettings, type TrackerKind, type TrackerSettings } from './refs.ts';

// Секция «Источники задач» формы свойств проекта (cyborg.project-settings, FR-1009, FR-1010) и хранение флагов: раздел config `settings.trackers.byProject`,
// слой воркспейса: `{ <id проекта>: { github, gitlab } }`. Прежний общий файл `trackers.json` не читается (решение D-00 о чистом листе).

export const OFF: TrackerSettings = { github: false, gitlab: false };

export const SECTION_ID = 'trackers';

/** Подсказки полей дописываются состоянием входа (`status`): форма берёт описание секции при каждом открытии, значит вход проверяется заново при каждом открытии (FR-1009). */
export function section(hints: Readonly<Record<TrackerKind, string>>): SettingsSection {
  return {
    id: SECTION_ID,
    title: 'Источники задач',
    order: 100,
    fields: [
      { id: 'github', kind: 'boolean', label: 'GitHub (gh)', hint: hints.github },
      { id: 'gitlab', kind: 'boolean', label: 'GitLab (glab)', hint: hints.gitlab },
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

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Значения секции: два булевых поля; лишние ключи отбрасываются, остальное - ошибка. */
export function parseValues(values: SettingsValues): TrackerSettings | null {
  return validateSettings(values);
}

export function valueProblems(values: SettingsValues): string[] {
  return parseValues(values) ? [] : ['Источники задач: «GitHub» и «GitLab» - да или нет'];
}

/** Что лежит в разделе config: негодные записи отбрасываются поштучно, остальные остаются. */
export function readByProject(raw: unknown): Record<string, TrackerSettings> {
  const out: Record<string, TrackerSettings> = {};
  if (!isRecord(raw)) return out;
  for (const [id, value] of Object.entries(raw)) {
    const flags = validateSettings(value);
    if (flags) out[id] = flags;
  }
  return out;
}

export interface SettingsStore {
  /** Раздел `byProject` в его текущем виде. */
  read(): Record<string, TrackerSettings>;
  write(byProject: Record<string, TrackerSettings>): Promise<void>;
}

const sameFlags = (a: TrackerSettings, b: TrackerSettings): boolean => a.github === b.github && a.gitlab === b.gitlab;

/** Источники проектов: чтение, запись и события; сброс кэша входа при изменении включённых источников (FR-1019). */
export class SourceSettings {
  private readonly listeners = new Set<(projectId: string) => void>();

  private readonly store: SettingsStore;
  private readonly resetAuth: () => void;

  constructor(store: SettingsStore, resetAuth: () => void) {
    this.store = store;
    this.resetAuth = resetAuth;
  }

  of(projectId: string): TrackerSettings {
    return this.store.read()[projectId] ?? OFF;
  }

  all(): Record<string, TrackerSettings> {
    return this.store.read();
  }

  async save(projectId: string, values: SettingsValues): Promise<void> {
    const next = parseValues(values);
    if (!next) throw new Error(valueProblems(values).join('; '));
    const all = { ...this.store.read() };
    const prev = all[projectId] ?? OFF;
    if (next.github || next.gitlab) all[projectId] = next;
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
export function projectSettings(settings: SourceSettings, status: () => Promise<TrackersStatus>, statusWaitMs = 4000): ProjectSettings {
  return {
    section: async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const waited = await Promise.race([
          status().then((s) => statusHints(s), (error: unknown) => failedHints(error instanceof Error ? error.message : String(error))),
          new Promise<Record<TrackerKind, string>>((resolve) => {
            timer = setTimeout(() => resolve(failedHints(`нет ответа за ${statusWaitMs / 1000} с`)), statusWaitMs);
          }),
        ]);
        return section(waited);
      } finally {
        clearTimeout(timer);
      }
    },
    load: async (projectId) => ({ ...(projectId === null ? OFF : settings.of(projectId)) }),
    validate: async (_projectId, values) => valueProblems(values),
    save: (projectId, values) => settings.save(projectId, values),
    onChange: (listener) => settings.onChange(listener),
  };
}
