import type { PluginContext, PluginModule, Subscription } from '@cyborg-harness/contracts';
import type { EnvSnapshot, ManagedEnvironment, ProjectPrelaunch } from '@cyborg-plugins/contracts';
import { evaluate, loginPath, SHELL, type Run } from './env-eval.ts';
import { ManagedEnv, type EnvStamp, type Overlay } from './managed-env.ts';
import { direnvCommand, PRELAUNCH_FILE, prelaunchDialog, PrelaunchGate, PrelaunchStore, type ApprovalState, type PrelaunchPlace } from './prelaunch.ts';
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

/**
 * Команда проекта перед запуском Claude: `cyborg.prelaunch` для `sessions` и команды блока окна. Подтверждают команду только человек в окне
 * (`managed-env.prelaunch-*` чужим плагинам не открыты) и кнопка вопроса ядра; членов контракта для этого нет.
 */
function prelaunch(ctx: PluginContext, run: Run, shell: () => string): { commit(): Promise<void> } {
  // Раздел воркспейса: ядро держит его по пути файла воркспейса. Приложение без `state` - подтверждения живут до его закрытия.
  const state: ApprovalState = {
    get: () => ctx.state?.get() ?? {},
    async set(layer, data) {
      if (!ctx.state) throw new Error('у приложения нет раздела state');
      await ctx.state.set(layer, data);
    },
  };
  // `consumes`, а не `optional`: владельцу слоя окружения ждать поставщика запрещено ядром, а проекты нужны только после старта.
  const projectsOf = () => ctx.contracts.all('cyborg.projects', 1)[0]?.impl;
  const project = async (projectId: string): Promise<PrelaunchPlace | null> => (await projectsOf()?.list())?.find((p) => p.id === projectId) ?? null;
  const store = new PrelaunchStore(fileStorage(ctx.os.fs, run, ctx.os.paths.data, PRELAUNCH_FILE, '{}'));
  const gate = new PrelaunchGate({
    store,
    state,
    fs: ctx.os.fs,
    project,
    ask: async (command, place) => {
      const answer = await ctx.dialogs.show(prelaunchDialog(command, place));
      return answer === 'run' || answer === 'skip' ? answer : 'cancel';
    },
    log: (message) => ctx.log(message, 'warn'),
  });

  const str = (value: unknown): string => {
    if (typeof value !== 'string') throw new Error('Некорректные аргументы');
    return value;
  };
  const provided: ProjectPrelaunch = { ready: async (id) => gate.ready(str(id)), command: async (id, cwd) => gate.command(str(id), str(cwd)) };
  ctx.subscriptions.add(ctx.contracts.provide('cyborg.prelaunch', '1.0', provided));

  const save = async (projectId: string, command: string): Promise<void> => {
    if (!(await project(projectId))) throw new Error('Проект не найден');
    await gate.save(projectId, command);
  };
  /** Правка поля, ещё не сохранённая: Escape и крестик окна вид не переживает, а закрытие окна её сохраняет. */
  let draft: { readonly projectId: string; readonly command: string } | undefined;

  const reg = (name: string, handler: (...args: unknown[]) => unknown): void => void ctx.subscriptions.add(ctx.commands.register(`managed-env.prelaunch-${name}`, handler));
  reg('view', async () => {
    const selected = (await projectsOf()?.selected()) ?? null;
    const view = { project: selected && { id: selected.id, name: selected.name }, command: '', direnv: direnvCommand(shell()) };
    if (!selected) return view;
    try {
      return { ...view, command: await store.of(selected.id) };
    } catch (error) {
      // Поле остаётся рабочим: сохранение новой команды чинит повреждённый файл.
      return { ...view, direnv: '', problem: messageOf(error) };
    }
  });
  reg('save', (projectId, command) => {
    draft = undefined;
    return save(str(projectId), str(command));
  });
  reg('draft', (projectId, command) => {
    draft = command === undefined ? undefined : { projectId: str(projectId), command: str(command) };
  });

  return {
    async commit() {
      const left = draft;
      draft = undefined;
      if (left) await save(left.projectId, left.command).catch((error: unknown) => ctx.log(`команда перед запуском не сохранена: ${messageOf(error)}`, 'error'));
    },
  };
}

const plugin: PluginModule = {
  state: { defaults: { approved: [] } },
  async activate(ctx: PluginContext) {
    const processes = ctx.os.process;
    const layer = ctx.os.envLayer;
    if (!processes) throw new Error('нет права process: проверьте манифест');
    if (!layer) throw new Error('нужно ядро с ctx.os.envLayer (контракты 1.0.0-rc.11 и новее)');
    const run = processes.run.bind(processes);
    let inherited: Record<string, string> = {};
    // До первого `await`: запуск, пришедший, пока плагин поднимается, уже видит контракт и не уходит без команды.
    const commands = prelaunch(ctx, run, () => inherited.SHELL || '/bin/bash');
    inherited = await inheritedEnv(run);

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
    reg('open', async () => {
      await ctx.views.modal('env', { title: 'Окружение', size: { width: 820, height: 640 }, escape: 'view' });
      await commands.commit();
    });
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
