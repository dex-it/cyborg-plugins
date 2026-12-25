import type { PluginModule } from '@cyborg-harness/contracts';
import type { SessionsV13 } from '@cyborg-plugins/contracts';
import { registerCommands } from './commands.ts';
import { CONTRACT_VERSION, createContract } from './contract.ts';
import { createDelegate } from './delegate.ts';
import { createEnvRestart } from './env-restart.ts';
import { createInput } from './input.ts';
import { createLauncher } from './launcher.ts';
import { provideFontSize } from './font-size-contract.ts';
import { keptState } from './kept-state.ts';
import { numberInTitle, Numbers } from './numbers.ts';
import { Registry } from './registry.ts';
import { createBridge } from './view-bridge.ts';
import { keepWindowTitle } from './window-title.ts';

export { CHANNELS } from './commands.ts';

// Плагин sessions: сессии агентов - вкладки, терминал в pty ядра, события сессии и контракт `cyborg.sessions`.
// Потребитель `cyborg.agent` (описывает запуск и переводит следы агента в события), `cyborg.session-prompt` (фрагменты системного промпта) и `cyborg.agent-tool`
// (инструменты агента по MCP: сервер и инструменты сессий - delegate.ts). Каталоги проверяются по `cyborg.projects`. Терминал держит pty-хост ядра: процесс переживает перезапуск хоста плагина и окна.
const plugin: PluginModule = {
  state: { defaults: {} },
  async activate(ctx) {
    const pty = ctx.os.pty;
    if (!pty) throw new Error('у приложения нет pty');
    const registry = new Registry((error) => ctx.log(`слушатель cyborg.sessions: ${String(error)}`, 'warn'));
    // Номера занятых вкладок считаются до первого запуска и подхвата: новая сессия не получает номер уже открытой.
    const kept = keptState(ctx);
    const numbers = new Numbers(kept.get().last, (last) => kept.set({ last }));
    for (const doc of await ctx.documents.list()) numbers.seen(numberInTitle(doc.title));
    // Делегирование (M-04): MCP-сервер сессий, токены, плагин Claude Code. Launcher получает его только через `hooks`.
    const delegate = createDelegate(ctx, registry, numbers);
    // Устаревшее окружение и перезапуск (T-17): отметка снимается, когда вкладка появилась.
    const envRestart = createEnvRestart(ctx, registry, delegate, kept);
    const launcher = createLauncher(ctx, pty, registry, numbers, {
      ...delegate.hooks,
      attach: (tab, lineage, adopted) => {
        delegate.hooks.attach(tab, lineage, adopted);
        envRestart.started(tab);
      },
    });
    delegate.bind(launcher);
    const input = createInput(registry);
    const bridge = createBridge(ctx, registry, launcher, envRestart.mark, delegate.contextOf, delegate.childIds);
    const sessions: SessionsV13 = {
      ...bridge.decorate(createContract(ctx, registry, launcher, input, delegate.remoteOf)),
      adoptRemote: (sessionId, remote) => delegate.adoptRemote(sessionId, remote),
      setBuiltin: (name, enabled) => delegate.setBuiltin(name, enabled),
    };
    ctx.contracts.provide('cyborg.sessions', CONTRACT_VERSION, sessions);
    provideFontSize(ctx, kept);
    registerCommands(ctx, registry, launcher, input, bridge.opened);
    envRestart.bind(launcher, bridge);
    delegate.registerCommands();
    await delegate.start();
    keepWindowTitle(ctx, bridge.projectChanged);
    // Человек закрыл вкладку в окне: сессии за ней больше не на что показываться, процесс завершается, метки уходят.
    ctx.documents.onClose((doc) => {
      const tab = registry.byDoc(doc);
      if (!tab) return;
      registry.remove(tab.sessionId);
      delegate.forget(tab.sessionId);
      void tab.handle?.kill().catch(() => undefined);
      bridge.nudge();
    });
    await launcher.adopt().catch((error: unknown) => ctx.log(`подхват оставленных сессий: ${String(error)}`, 'warn'));
    const tabs = await ctx.documents.list();
    if (tabs.length > 0) ctx.log(`с прошлого запуска: ${String(tabs.length)} вкладок, вышедшие ждут восстановления`);
    return { dispose: () => delegate.dispose() };
  },
};

export default plugin;
