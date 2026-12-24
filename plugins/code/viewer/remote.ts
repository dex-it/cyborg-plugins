import type { PluginContext, Remote, Sessions } from '@cyborg-harness/contracts';
import type {} from '@cyborg-plugins/contracts';
import type { ReadReply } from './protocol.ts';

// Файлы клонов удалённой вкладки (FR-17006, M-05d). Каталоги клонов отдаёт `cyborg.sessions` 1.4 (`list`, `SessionInfo.remote.roots`), читает хост командой `cyborg.remote-sessions.fs`
// (только чтение, границу клонов держит демон). Путь хоста плагин не разбирает: файл удалённый, если он лежит под одним из `roots`. Запись, запуск и «открыть в системе» для него закрыты.

export interface RemoteFile {
  readonly resumeId: string;
}

export const REMOTE_READ_ONLY = 'Файл на хосте удалённой сессии открыт только для чтения';

const underRoot = (root: string, path: string): boolean => path === root || path.startsWith(`${root.replace(/\/+$/, '')}/`);

export interface RemoteSide {
  /** Удалённая сессия, в клоне которой лежит путь (по `cyborg.sessions.list` сейчас); иначе `undefined`. */
  find(path: string): Promise<RemoteFile | undefined>;
  /** Принадлежит ли путь клонам именно этой сессии на хосте. */
  owns(resumeId: string, path: string): Promise<boolean>;
  read(resumeId: string, path: string): Promise<ReadReply>;
  head(resumeId: string, path: string): Promise<string | null>;
  root(resumeId: string, path: string): Promise<string | null>;
}

export function createRemote(ctx: PluginContext): RemoteSide {
  const call = async (resumeId: string, op: string, path: string): Promise<unknown> => {
    const hosts = ctx.contracts.all('cyborg.remote-sessions', 1)[0]?.impl;
    if (!hosts) throw new Error('нет плагина remote-sessions');
    return hosts.fs(resumeId, op, path);
  };
  async function find(path: string): Promise<RemoteFile | undefined> {
    const sessions = ctx.contracts.get('cyborg.sessions', 1) as Remote<Sessions> | undefined;
    if (typeof sessions?.list !== 'function') return undefined;
    try {
      for (const tab of await sessions.list()) {
        if (tab.remote !== undefined && tab.remote.roots.some((root) => underRoot(root, path))) return { resumeId: tab.remote.resumeId };
      }
    } catch (error) {
      ctx.log(`cyborg.sessions.list: ${error instanceof Error ? error.message : String(error)}`, 'warn');
    }
    return undefined;
  }
  return {
    find,
    async owns(resumeId, path) {
      return (await find(path))?.resumeId === resumeId;
    },
    async read(resumeId, path) {
      const value = await call(resumeId, 'read', path);
      const v = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
      if (typeof v.content === 'string') return { content: v.content };
      return {
        error: typeof v.error === 'string' ? v.error : 'Файл не прочитан',
      };
    },
    async head(resumeId, path) {
      const value = await call(resumeId, 'head', path);
      return typeof value === 'string' ? value : null;
    },
    async root(resumeId, path) {
      const value = await call(resumeId, 'root', path);
      return typeof value === 'string' && value !== '' ? value : null;
    },
  };
}
