// Значения подстановок кнопок (FR-12003): ветка - git каталога сессии сейчас, PR - из метки сессии либо открытый PR/MR ветки (`cyborg.pr-lookup`),
// задача - из метки сессии. Перенос `commandValues` и `prOfSession` из src/renderer/app.ts ai-cyborg.

import type { PrLookupResult, SessionLabels } from '@cyborg-plugins/contracts';
import type { Placeholder, PlaceholderValues } from './commands.ts';

export interface SessionPlace {
  /** Каталог, в котором сессия начата. */
  readonly start: string;
  /** Каталог сессии сейчас. */
  readonly cwd: string;
  readonly remote?: { readonly resumeId: string; readonly roots: readonly string[] };
}

export interface ValueSources {
  place(sessionId: string): Promise<SessionPlace | undefined>;
  labels(sessionId: string): Promise<SessionLabels | null>;
  /** Ветка репозитория каталога; `null` - ветки нет или git недоступен. */
  branch(place: SessionPlace): Promise<string | null>;
  /** Поставщики `cyborg.pr-lookup`; пусто - искать PR нечем. */
  lookups(): readonly ((request: { repo: string; branch: string }) => Promise<PrLookupResult>)[];
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Ключ задачи Jira из метки: трекер пишет ключ привязки `<проект>\0jira:KEY`. */
export function taskValue(labels: SessionLabels | null): string | null {
  const task = labels?.task;
  if (!task) return null;
  const jira = /\0jira:([A-Za-z][A-Za-z0-9_]*-\d+)$/.exec(task.key)?.[1];
  return jira ?? task.url ?? null;
}

async function prOfSession(sources: ValueSources, labels: SessionLabels | null, place: SessionPlace | undefined, branch: string | null): Promise<string> {
  if (labels?.mr?.url) return labels.mr.url;
  if (place?.remote) throw new Error('PR удалённой сессии Cyborg не ищет: репозитории на хосте не входят в локальные трекеры');
  if (!place || !branch) throw new Error('у сессии нет ветки git');
  const lookups = sources.lookups();
  if (!lookups.length) throw new Error('PR/MR искать нечем: плагин трекеров не включён');
  let reason = '';
  for (const find of lookups) {
    let found: PrLookupResult;
    try {
      found = await find({ repo: place.start, branch });
    } catch (error) {
      throw new Error(`не удалось получить PR/MR: ${messageOf(error)}`);
    }
    if ('url' in found) return found.url;
    reason = found.reason;
  }
  throw new Error(reason);
}

export async function sessionValues(sources: ValueSources, sessionId: string, needs: readonly Placeholder[]): Promise<PlaceholderValues> {
  const values: PlaceholderValues = {};
  const needsPlace = needs.includes('branch') || needs.includes('pr');
  const place = needsPlace ? await sources.place(sessionId) : undefined;
  const labels = needs.includes('task') || needs.includes('pr') ? await sources.labels(sessionId) : null;
  const branch = place ? await sources.branch(place) : null;
  if (needs.includes('branch')) values.branch = branch;
  if (needs.includes('task')) values.task = taskValue(labels);
  if (needs.includes('pr')) values.pr = await prOfSession(sources, labels, place, branch);
  return values;
}
