import type { PluginContext, PluginModule, Subscription } from '@cyborg-harness/contracts';
import type { EnvSnapshot, ManagedEnvironment } from '@cyborg-plugins/contracts';
import { evaluate, loginPath, SHELL, type Run } from './env-eval.ts';
import { ManagedEnv, type EnvStamp, type Overlay } from './managed-env.ts';
import { fileStorage } from './storage.ts';

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Окружение приложения: владелец слоя получает его целиком в своих программах. Спрашивается до первого `envLayer.set`, пока слой пуст; значения живут только в памяти. */
async function inheritedEnv(run: Run): Promise<Record<string, string>> {
  const res = await run(SHELL, ['-c', 'exec /usr/bin/env -0'], { timeoutMs: 10_000 });
  if (res.code !== 0) throw new Error(`окружение приложения не прочитано: код ${String(res.code)}`);
  const entries = res.stdout.split('\0').flatMap((line): [string, string][] => {
    const at = line.indexOf('=');
    return at > 0 ? [[line.slice(0, at), line.slice(at + 1)]] : [];
  });
  return Object.fromEntries(entries);
}

const plugin: PluginModule = {
  async activate(ctx: PluginContext) {
    const processes = ctx.os.process;
    const layer = ctx.os.envLayer;
    if (!processes) throw new Error('нет права process: проверьте манифест');
    if (!layer) throw new Error('нужно ядро с ctx.os.envLayer (контракты 1.0.0-rc.11 и новее)');
    const run = processes.run.bind(processes);
    const inherited = await inheritedEnv(run);

    // Пока слой не отдан, программы других плагинов ждут: первый раз он уходит после стартового вычисления.
    let started = false;
    let pushed: Promise<unknown> = Promise.resolve();
    const push = (overlay: Overlay): void => {
      if (!started) return;
      const value = { set: Object.fromEntries(overlay.set), unset: [...overlay.unset] };
      // В тексте отказа ядра значений нет.
      pushed = pushed.then(() => layer.set(value)).catch((error: unknown) => ctx.log(`слой окружения не передан ядру: ${messageOf(error)}`, 'error'));
    };

    const listeners = new Set<() => void>();
    const channel = ctx.views.channel('env');
    const changed = (): void => {
      for (const listener of listeners) listener();
      // Окно закрыто - сообщать некому.
      void channel.post({ type: 'changed' }).catch(() => undefined);
    };

    await ctx.os.fs.mkdir(ctx.os.paths.data);
    const env = await ManagedEnv.open({
      storage: fileStorage(ctx.os.fs, run, ctx.os.paths.data),
      inherited: () => inherited,
      names: () => layer.names(),
      evaluate: (command, request) => evaluate(command, { run, overlay: request.overlay, path: request.path, signal: request.signal }),
      // Оболочка входа - унаследованная: выбранная в «Окружении» SHELL уходит процессам, но не выбирает, чем спрашивать PATH.
      loginPath: () => loginPath(run, inherited.SHELL ?? '', inherited.PATH ?? ''),
      onOverlay: push,
      onChange: changed,
    });
    ctx.subscriptions.add({ dispose: () => env.dispose() });

    // Файл общий для окон: чужая запись подхватывается. Каталог, а не файл: файла может ещё не быть.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const watch = await ctx.os.fs.watch(ctx.os.paths.data, () => {
      clearTimeout(timer);
      timer = setTimeout(() => void env.reload().catch((error: unknown) => ctx.log(`окружение не перечитано: ${messageOf(error)}`, 'warn')), 100);
    });
    ctx.subscriptions.add({
      dispose: () => {
        clearTimeout(timer);
        watch.dispose();
      },
    });

    const provided: ManagedEnvironment = {
      snapshot: async (): Promise<EnvSnapshot> => {
        const overlay = env.overlay();
        return { set: Object.fromEntries(overlay.set), unset: [...overlay.unset], starting: !started };
      },
      stamp: (remote) => env.stamp(remote),
      stale: (stamp) => env.stale(stamp as EnvStamp),
      onChange: (listener): Subscription => {
        listeners.add(listener);
        return { dispose: () => void listeners.delete(listener) };
      },
    };
    ctx.subscriptions.add(ctx.contracts.provide('cyborg.env', '1.0', provided));

    const reg = (name: string, handler: (...args: unknown[]) => unknown): void => void ctx.subscriptions.add(ctx.commands.register(`managed-env.${name}`, handler));
    reg('open', async () => void (await ctx.views.modal('env', { title: 'Окружение', size: { width: 820, height: 640 } })));
    reg('view', () => env.view());
    reg('names', () => env.inheritedNames());
    reg('save', async (defs) => {
      await env.save(defs);
      return env.view();
    });
    reg('select', (name, candidate) => env.select(name, candidate));
    reg('unset', (name) => env.unset(name));
    reg('untouch', (name) => env.untouch(name));
    reg('remove', (name) => env.remove(name));
    reg('cancel', (name) => env.cancel(name));
    reg('reveal', (name) => env.reveal(name));
    reg('failure-output', (name) => env.failureOutput(name));

    // Без ожидания: активация плагина ограничена по времени, а выражение может ждать pinentry до 60 с.
    void env.start().finally(() => {
      started = true;
      push(env.overlay());
      changed();
    });
    return undefined;
  },
};

export default plugin;
