import type { Remote } from '@cyborg-harness/contracts';
import type { SessionBinding, SessionBindingKind, SessionsV12 } from '@cyborg-plugins/contracts';

// Привязка сессии к задаче или MR (FR-1015, FR-2014): метки сессии у `sessions` (`cyborg.sessions` 1.2: `setLabels`, `find`, `labels`), в памяти. Вместо прежнего реестра `TaskSessionRegistry` ai-cyborg
// объект трекера - ключ метки; чтобы общий remote у двух проектов не смешивал их сессии, ключ метки включает проект. Старт «по месту» (`decideStart`) и защита от двойного клика (`StartGuard`) - из task-flow.ts.

const SEP = '\u0000';

/** Ключ метки сессии: проект и ключ объекта трекера (`taskKey` задачи, ключ MR, ключ Jira). */
export const bindingKey = (projectId: string, key: string): string => `${projectId}${SEP}${key}`;

/** Ключ объекта трекера из ключа метки. */
export const objectKey = (key: string): { projectId: string; key: string } | null => {
  const at = key.indexOf(SEP);
  return at < 0 ? null : { projectId: key.slice(0, at), key: key.slice(at + 1) };
};

export function statusText(task: { state: 'open' | 'closed'; workflow: readonly string[] }): string {
  return [task.state === 'open' ? 'открыта' : 'закрыта', ...task.workflow].join(', ');
}

export interface BoundObject {
  readonly key: string;
  readonly title: string;
  readonly status?: string;
  readonly url?: string;
}

/** Метка сессии для объекта трекера: название для заголовка вкладки, статус и ссылка (FR-1014: «#N название», статус рядом). */
export const toBinding = (projectId: string, object: BoundObject): SessionBinding => ({
  key: bindingKey(projectId, object.key),
  title: object.title,
  ...(object.status !== undefined && { status: object.status }),
  ...(object.url !== undefined && { url: object.url }),
});

type Sessions = Remote<SessionsV12> | undefined;

/** Живая сессия проекта по объекту трекера; поставщик сессий не даёт `find` (старше 1.2) или сессии нет - `null`. */
export async function findSession(sessions: Sessions, kind: SessionBindingKind, projectId: string, key: string): Promise<string | null> {
  if (typeof sessions?.find !== 'function') return null;
  return sessions.find(kind, bindingKey(projectId, key));
}

/** Ставит или обновляет метку: заголовок вкладки следует за статусом объекта по мере обновления панели. */
export async function bindSession(sessions: Sessions, sessionId: string, kind: SessionBindingKind, projectId: string, object: BoundObject): Promise<void> {
  if (typeof sessions?.setLabels !== 'function') return;
  await sessions.setLabels(sessionId, { [kind]: toBinding(projectId, object) });
}

/** Ключи задач и MR проекта, у которых есть живая сессия: панель показывает их строки и тогда, когда они не вошли в список. */
export async function boundKeys(sessions: Sessions, kind: SessionBindingKind, projectId: string): Promise<string[]> {
  if (typeof sessions?.list !== 'function' || typeof sessions.labels !== 'function') return [];
  const keys: string[] = [];
  for (const info of await sessions.list()) {
    const binding = (await sessions.labels(info.id))?.[kind];
    const parsed = binding === undefined ? null : objectKey(binding.key);
    if (parsed !== null && parsed.projectId === projectId) keys.push(parsed.key);
  }
  return keys;
}

/** Ключи объектов, чья сессия создаётся: повторный клик до ответа `create` игнорируется. */
export class StartGuard {
  private readonly pending = new Set<string>();

  begin(projectId: string, key: string): boolean {
    const k = bindingKey(projectId, key);
    if (this.pending.has(k)) return false;
    this.pending.add(k);
    return true;
  }

  end(projectId: string, key: string): void {
    this.pending.delete(bindingKey(projectId, key));
  }
}

export type StartDecision = { action: 'switch' } | { action: 'create'; repo: string } | { action: 'menu'; repos: string[] } | { action: 'none' };

/** Что делает «Начать»: переключить на открытую сессию проекта, создать в единственном репозитории, спросить репозиторий или ничего. */
export function decideStart(hasOpenSession: boolean, taskRepos: readonly string[], projectRepos: readonly string[]): StartDecision {
  if (hasOpenSession) return { action: 'switch' };
  const repos = taskRepos.filter((r) => projectRepos.includes(r));
  if (repos.length === 1 && repos[0] !== undefined) return { action: 'create', repo: repos[0] };
  if (repos.length > 1) return { action: 'menu', repos };
  return { action: 'none' };
}
