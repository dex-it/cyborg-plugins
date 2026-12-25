import type { PluginContext, Subscription } from '@cyborg-harness/contracts';
import type { EnvStampValue } from '@cyborg-plugins/contracts';
import { REMOTE_AGENT, type Delegate } from './delegate.ts';
import type { KeptState } from './kept-state.ts';
import type { Launcher, Opened } from './launcher.ts';
import type { Registry, Tab } from './registry.ts';
import { remoteHosts } from './remote-hosts.ts';
import type { EnvMark } from './tab-info.ts';

// Устаревшее окружение и перезапуск (FR-21016): сессия, запущенная до смены переменных, работает со старыми значениями. Отметку при запуске и сравнение
// даёт `cyborg.env` (плагин managed-env, его может не быть): в отметке свёртки, а не значения, и живёт она только в памяти.
// Источник: staleSessions и restart из src/main/sessions.ts ai-cyborg (0406ec7).

/** Сколько ждать выхода процесса после просьбы завершиться. */
export const EXIT_WAIT_MS = 10_000;

export interface EnvRestart {
  /** Вкладка запущена или подхвачена: снимается отметка её окружения. */
  started(tab: Tab): void;
  /** Что изменилось у идущей сессии; `undefined` - окружение то же, сессия вышла или плагина окружения нет. */
  mark(sessionId: string): EnvMark | undefined;
  /** Launcher и вид создаются позже `hooks`: команда `sessions.restart` и подписка на окружение. */
  bind(launcher: Launcher, view: { nudge(): void; opened(sessionId: string): void }): void;
}

export function createEnvRestart(
  ctx: PluginContext,
  registry: Registry,
  delegate: Pick<Delegate, 'hush' | 'openedBySession'>,
  saved?: KeptState,
  exitWaitMs = EXIT_WAIT_MS,
): EnvRestart {
  const stamps = new Map<string, EnvStampValue>();
  const stale = new Map<string, readonly string[]>();
  // Отметки, показанные до перезапуска хоста: отметка подхваченной сессии снята уже после смены, и сравнение с ней прежней разницы не увидит.
  // Сверить, вернулось ли значение, нечем (свёртки на диск не пишутся), поэтому такая отметка держится до перезапуска сессии.
  const before = new Map<string, readonly string[]>(Object.entries(saved?.get().stale ?? {}));
  const namesOf = (sessionId: string): readonly string[] => [...new Set([...(before.get(sessionId) ?? []), ...(stale.get(sessionId) ?? [])])].sort();
  const keep = (): void => void saved?.set({ stale: Object.fromEntries([...new Set([...before.keys(), ...stale.keys()])].map((id) => [id, namesOf(id)])) });
  const restarting = new Set<string>();
  const env = () => ctx.contracts.get('cyborg.env', 1);
  let nudge = (): void => undefined;

  async function recount(): Promise<void> {
    const provider = env();
    let dirty = false;
    for (const [sessionId, stamp] of [...stamps]) {
      const names = provider ? await provider.stale(stamp) : [];
      if (!stamps.has(sessionId) || (stale.get(sessionId) ?? []).join() === names.join()) continue;
      if (names.length > 0) stale.set(sessionId, names);
      else stale.delete(sessionId);
      dirty = true;
    }
    if (!dirty) return;
    keep();
    nudge();
  }
  // Очередью: переменные меняются подряд, и опоздавшее сравнение не должно затереть более новое.
  let queue: Promise<void> = Promise.resolve();
  const check = (): void => {
    queue = queue.then(recount).catch((error: unknown) => ctx.log(`окружение сессий не сверено: ${String(error)}`, 'warn'));
  };

  const forget = (sessionId: string): void => {
    stamps.delete(sessionId);
    const marked = [stale.delete(sessionId), before.delete(sessionId)].some(Boolean);
    if (marked) keep();
  };
  registry.onRemoved(forget);
  registry.onChange(({ sessionId, change }) => void (change.type === 'exit' && forget(sessionId)));

  /** Выход процесса сессии: подписка до просьбы завершиться, иначе выход можно пропустить. */
  function exitOf(sessionId: string): { wait(): Promise<boolean>; dispose(): void } {
    let done = false;
    let wake = (): void => undefined;
    const subscription = registry.onChange((event) => {
      if (event.sessionId !== sessionId || event.change.type !== 'exit') return;
      done = true;
      wake();
    });
    return {
      wait: () =>
        new Promise((resolve) => {
          if (done) return resolve(true);
          const timer = setTimeout(() => resolve(false), exitWaitMs);
          wake = () => {
            clearTimeout(timer);
            resolve(true);
          };
        }),
      dispose: () => subscription.dispose(),
    };
  }

  /** Локальная продолжается `--resume` в своей вкладке (проект, каталоги и открывшая - из документа), удалённая засыпает на хосте и просыпается при запуске. */
  async function restart(launcher: Launcher, doc: string): Promise<Opened> {
    const tab = registry.byDoc(doc);
    let handle = tab?.handle;
    if (!tab || !handle) throw new Error('Сессия уже завершена');
    if (restarting.has(doc)) throw new Error('Сессия уже перезапускается');
    const remote = tab.agent === REMOTE_AGENT;
    if (remote && delegate.openedBySession(tab.sessionId)) throw new Error('Перезапуск недоступен: сессию ведёт вызвавшая');
    restarting.add(doc);
    try {
      const data = (await ctx.documents.list()).find((d) => d.id === doc)?.data;
      const resumeId = typeof data === 'object' && data !== null ? (data as { resumeId?: unknown }).resumeId : undefined;
      if (typeof resumeId !== 'string') throw new Error('Сессию нельзя перезапустить: разговор в ней ещё не начат');
      // Вопрос о команде перед запуском - до остановки процесса: отказ не должен оставить вкладку без сессии.
      if (tab.project !== undefined) await launcher.confirmPrelaunch(tab.agent, tab.project);
      // Пока шёл вопрос, вкладку могли закрыть, а процесс - выйти сам.
      const now = registry.byDoc(doc);
      if (!now) throw new Error('Вкладка уже закрыта');
      if (!now.handle) return await launcher.restore(doc);
      if (now.sessionId !== tab.sessionId) throw new Error('Сессия уже перезапущена');
      handle = now.handle;
      const exit = exitOf(tab.sessionId);
      const opener = delegate.hush(tab.sessionId);
      try {
        if (remote) await remoteHosts(ctx).sleep(resumeId);
        else await handle.kill();
        let exited = await exit.wait();
        // Терминал ssh не вышел сам: сессия на хосте уже спит, закрывается только он.
        if (!exited && remote) {
          await handle.kill();
          exited = await exit.wait();
        }
        if (!exited) throw new Error('процесс сессии не завершился');
      } catch (error) {
        opener.keep();
        throw error;
      } finally {
        exit.dispose();
      }
      try {
        return await launcher.restore(doc);
      } catch (error) {
        opener.exited();
        throw error;
      }
    } finally {
      restarting.delete(doc);
    }
  }

  return {
    started(tab) {
      const provider = env();
      if (!provider) return;
      void provider.stamp(tab.agent === REMOTE_AGENT).then(
        (stamp) => {
          if (!registry.live(tab.sessionId)) return;
          stamps.set(tab.sessionId, stamp);
          check();
        },
        (error: unknown) => ctx.log(`${tab.title}: окружение при запуске не отмечено: ${String(error)}`, 'warn'),
      );
    },
    mark(sessionId) {
      const tab = registry.live(sessionId);
      const names = namesOf(sessionId);
      if (!tab || names.length === 0) return undefined;
      // Удалённую, открытую другой сессией (spawn_agent), ведёт вызвавшая: перезапуск её потерял бы.
      return { names, restart: !(tab.agent === REMOTE_AGENT && delegate.openedBySession(sessionId)) };
    },
    bind(launcher, view) {
      nudge = () => view.nudge();
      ctx.commands.register('sessions.restart', async (doc) => {
        const opened = await restart(launcher, String(doc));
        view.opened(opened.sessionId);
        return opened;
      });
      let watching: Promise<Subscription> | undefined;
      const watch = (): void => {
        void watching?.then((s) => s.dispose()).catch(() => undefined);
        const provider = env();
        watching = provider && Promise.resolve(provider.onChange(check));
        watching?.catch((error: unknown) => ctx.log(`изменения окружения не отслеживаются: ${String(error)}`, 'warn'));
        check();
      };
      ctx.contracts.onChange('cyborg.env', watch);
      watch();
    },
  };
}
