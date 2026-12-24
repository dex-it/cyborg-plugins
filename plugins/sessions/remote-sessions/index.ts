import type { PluginContext, PluginModule, Remote, Subscription } from '@cyborg-harness/contracts';
import type { ProjectSettings, RemoteSessionsControl, SessionsV13, SettingsSection, SettingsValues } from '@cyborg-plugins/contracts';
import { Links, makeAgent } from './agent.ts';
import type { ProjectView } from './args.ts';
import { collectGitAuth, HOST_AGNOSTIC_TOKEN_ENV, type CliRunner } from './auth.ts';
import { ASSETS } from './assets.generated.ts';
import { Windows } from './windows.ts';
import { Voice } from './voice.ts';
import { hostProblems, readHosts, splitList, validateHosts } from './hosts.ts';
import { CLAUDE_TOKEN_ENV, hostEnv } from './env.ts';
import { Host } from './host.ts';
import { buildMirror, previewOf, type ClaudeMirror, type MirrorConsent, type MirrorPreview } from './mirror.ts';
import { MirrorStore } from './mirror-store.ts';
import { Outcomes } from './outcome.ts';
import { bundleOf, type AgentdBundle } from './install.ts';
import { RemoteService } from './service.ts';
import { Ssh } from './ssh.ts';
import { ClaudeTokenStore } from './token.ts';

export { NO_TARGET_SCRIPT } from './agent.ts';

/** Каналы владельца ai-cyborg -> команды плагина; тест соответствия сверяет их с манифестом. */
export const CHANNELS = {
  'remote:create': 'remote-sessions.create',
  'remote:discover': 'remote-sessions.discover',
  'remote:fs': 'remote-sessions.fs',
  'remote:search': 'remote-sessions.search',
  'remote:wake': 'remote-sessions.wake',
  'remote:remove-asleep': 'remote-sessions.remove-asleep',
  'remote:disk': 'remote-sessions.disk',
  'remote:purge': 'remote-sessions.purge',
  'remote:claude-token:status': 'remote-sessions.claude-token.status',
  'remote:claude-token:set': 'remote-sessions.claude-token.set',
  'remote:claude-token:clear': 'remote-sessions.claude-token.clear',
  'history:remote': 'remote-sessions.history',
  'menu:hosts': 'remote-sessions.open-hosts',
} as const;

const SECTION: SettingsSection = {
  id: 'ssh',
  title: 'Удалённые хосты (SSH)',
  order: 300,
  fields: [
    {
      id: 'hosts',
      kind: 'list',
      label: 'Хосты',
      placeholder: 'dev1, build-box',
      hint: 'Алиасы из ~/.ssh/config, до 32 через запятую. Сессия клонирует репозитории проекта на хост и запускает там claude; вход по ключу через ssh-agent, без пароля.',
    },
    {
      id: 'voiceHosts',
      kind: 'list',
      label: 'Хосты с голосовым вводом',
      placeholder: 'dev1',
      hint: 'Из списка выше: на них микрофон этого компьютера пробрасывается для /voice в Claude Code. Каждая запись начинается после вашего согласия в диалоге Cyborg. Пусто - голос выключен. Нужен sshd с AllowStreamLocalForwarding.',
    },
  ],
};

const KNOWN_MAX = 200;
/** Предел текста окна: длиннее ядро не примет. */
const MAX_DIALOG_TEXT = 2000;
/** 32 случайных байта, base64url без заполнителя: 43 знака (форма токенов `sessions`). */
function token43(): string {
  let text = '';
  for (const byte of crypto.getRandomValues(new Uint8Array(32))) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const plugin: PluginModule = {
  config: { defaults: { hosts: {}, voiceHosts: {}, autopickup: true } },
  state: { defaults: {} },
  async activate(ctx: PluginContext) {
    const { config, state } = ctx;
    // Разделы объявлены манифестом; без них (среда без хранилища слоёв) хосты и экземпляр живут в памяти до выгрузки.
    const memory: { hosts: Record<string, unknown>; voiceHosts: Record<string, unknown> } = { hosts: {}, voiceHosts: {} };
    const autopickup = (): boolean => (config ? config.get().autopickup !== false : true);
    const hostsDoc = (): unknown => (config ? config.get().hosts : memory.hosts);
    const process = ctx.os.process;
    if (!process || !ctx.os.env) throw new Error('нет права process или env: проверьте манифест');
    const run = process.run.bind(process);

    // Хосты проектов: раздел config, слой воркспейса, `hosts: { <id проекта>: [алиасы] }`.
    const hostsOf = (projectId: string): string[] => {
      const all = hostsDoc();
      return isRecord(all) ? readHosts(all[projectId]) : [];
    };
    const voiceDoc = (): unknown => (config ? config.get().voiceHosts : memory.voiceHosts);
    // Хосты с голосом: подмножество хостов проекта (как voiceHosts в ai-cyborg: вне hosts отбрасываются), поля нет - голос выключен.
    const voiceHostsOf = (projectId: string): string[] => {
      const all = voiceDoc();
      const hosts = hostsOf(projectId);
      return isRecord(all) ? readHosts(all[projectId]).filter((h) => hosts.includes(h)) : [];
    };
    const voiceOn = (host: string): boolean => {
      const all = hostsDoc();
      return isRecord(all) && Object.keys(all).some((projectId) => voiceHostsOf(projectId).includes(host));
    };
    const allHosts = (): string[] => {
      const all = hostsDoc();
      return isRecord(all) ? [...new Set(Object.values(all).flatMap(readHosts))] : [];
    };

    // Экземпляр Cyborg: то же окно после обрыва забирает свои сессии у демона. Хранится в state, чтобы пережить перезапуск.
    const stored = state?.get().instance;
    let instance: string = typeof stored === 'string' && /^[0-9a-f-]{36}$/.test(stored) ? stored : '';
    // Хосты сессий (`sid -> алиас`): по идентификатору сессии `launch` находит хост без опроса всех; хранится, сколько помещается в KNOWN_MAX последних.
    const known = new Map<string, string>(
      Object.entries(isRecord(state?.get().sessions) ? (state?.get().sessions as Record<string, unknown>) : {}).filter((e): e is [string, string] => typeof e[1] === 'string'),
    );
    const persist = (): Promise<unknown> | undefined => state?.set('workspace', { instance, sessions: Object.fromEntries(known) });
    if (!instance) {
      instance = crypto.randomUUID();
      await persist();
    }

    const env = async (): Promise<Record<string, string>> => {
      const sock = await ctx.os.env?.get('SSH_AUTH_SOCK');
      return sock ? { SSH_AUTH_SOCK: sock } : {};
    };
    const ssh = new Ssh(run, env, typeof process.spawn === 'function' ? process.spawn.bind(process) : undefined);
    const links = new Links();
    const tokenStore = new ClaudeTokenStore(ctx.os.secrets);
    // Управляемое окружение (плагин managed-env, его может не быть): переменные сессий на хостах и запасной токен входа.
    const hostEnvironment = hostEnv({ contract: () => ctx.contracts.get('cyborg.env', 1), inherited: async () => ctx.os.env?.get(CLAUDE_TOKEN_ENV) });
    const bundle: AgentdBundle = await bundleOf(ASSETS['agentd/agentd.js'] ?? '', ASSETS['agentd/client.js'] ?? '');

    const hosts = new Map<string, Host>();
    // Выгрузка и выключение: каналы закрываются без остановки демонов, сессии на хостах живут дальше.
    ctx.subscriptions.add({ dispose: () => void [...hosts.values()].forEach((h) => h.close()) });
    let windows: Windows | undefined;
    // Итоги сессий без смотрящего терминала: принимает `sessions`, окно с отказом уборки показывает этот плагин.
    const outcomes = new Outcomes({
      host: (alias) => hostFor(alias),
      tell: (sid) => ctx.commands.run('sessions.remote-outcome', sid),
      warn: (title, message) =>
        void ctx.dialogs.show({ kind: 'ask', title, message: message.slice(0, MAX_DIALOG_TEXT), buttons: [{ id: 'ok', label: 'Закрыть' }] }).catch((error: unknown) => ctx.log(`${title}: ${message} (окно не показано: ${String(error)})`, 'warn')),
      log: (message) => ctx.log(message, 'warn'),
    });
    ctx.subscriptions.add(outcomes);
    const hostFor = (alias: string): Host => {
      let host = hosts.get(alias);
      if (!host) {
        host = new Host({
          host: alias,
          ssh,
          bundle,
          instance,
          claudeToken: async () => (await tokenStore.get()) !== null || (await hostEnvironment.token()) !== null,
          onDisk: (name, disk) => windows?.lowSpace(name, disk),
          wanted: () => links.wanted(alias) || outcomes.wanted(alias),
          onMessage: (msg) => outcomes.message(msg),
          onReconnect: () => outcomes.reconnected(alias),
          onState: (state) => {
            links.channel(alias, state.online);
            if (!state.online && state.reason) ctx.log(`канал к ${alias}: ${state.reason}`, 'warn');
          },
        });
        hosts.set(alias, host);
      }
      return host;
    };

    const projectsContract = (): ReturnType<typeof ctx.contracts.get<'cyborg.projects', 1>> => ctx.contracts.get('cyborg.projects', 1);
    const projectView = async (projectId: string): Promise<ProjectView | undefined> => {
      const found = (await projectsContract()?.list())?.find((p) => p.id === projectId);
      return found ? { repos: found.repos, hosts: hostsOf(projectId) } : undefined;
    };
    const projectOf = async (cwd: string): Promise<ProjectView | undefined> => {
      const found = (await projectsContract()?.list())?.find((p) => p.repos.some((r) => cwd === r || cwd.startsWith(`${r}/`)));
      return found ? { repos: found.repos, hosts: hostsOf(found.id) } : undefined;
    };

    // Слой «Окружения» идёт всем программам: пустое значение самого вызова главнее него, а пустую переменную gh и glab считают не заданной.
    const unset = Object.fromEntries(HOST_AGNOSTIC_TOKEN_ENV.map((name) => [name, '']));
    const cli: CliRunner = async (cmd, args) => {
      const res = await run(cmd, args, { timeoutMs: 20_000, env: unset });
      return { code: res.code, stdout: res.stdout };
    };
    const service = new RemoteService({
      host: hostFor,
      hostOf: (sid) => known.get(sid),
      remember: (sid, host) => {
        if (known.get(sid) === host) return;
        known.delete(sid);
        known.set(sid, host);
        while (known.size > KNOWN_MAX) known.delete(known.keys().next().value as string);
        void persist()?.catch(() => undefined);
      },
      aliases: allHosts,
      project: projectView,
      originUrl: async (dir) => {
        const res = await run('git', ['remote', 'get-url', 'origin'], { cwd: dir, timeoutMs: 20_000 }).catch(() => undefined);
        const url = res?.code === 0 ? res.stdout.trim() : '';
        return url || null;
      },
      gitAuth: (urls) => collectGitAuth(urls, cli),
      claudeToken: () => tokenStore.get(),
      env: hostEnvironment,
      uuid: () => crypto.randomUUID(),
      secret: token43,
      outcomes,
      log: (message) => ctx.log(message, 'warn'),
      mirror: async () => {
        const consent = await mirrorStore.get();
        return consent.enabled ? { mirror: await localMirror(), consent } : null;
      },
    });

    // Зеркало настройки Claude: по умолчанию выключено; включает человек в окне после просмотра списка (`mirror.set` принимает только ту подпись, что окно показало).
    const mirrorStore = new MirrorStore(ctx.os.fs, ctx.os.paths.data);
    const localMirror = (): Promise<ClaudeMirror> => {
      const home = ctx.os.paths.home;
      return buildMirror(ctx.os.fs, { home, configDir: `${home}/.claude`, claudeJson: `${home}/.claude.json` });
    };
    const mirrorPreview = async (): Promise<MirrorPreview> => previewOf(await localMirror(), await mirrorStore.get());
    const mirrorSet = async (enabled: unknown, seen: unknown, mcp: unknown, envNames: unknown): Promise<MirrorPreview> => {
      const mirror = await localMirror();
      if (enabled === true && seen !== mirror.hash) throw new Error('содержимое ~/.claude изменилось с момента показа списка: откройте окно заново и проверьте, что уйдёт на хост');
      const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
      const consent: MirrorConsent = {
        enabled: enabled === true,
        mcp: list(mcp).filter((n) => n in mirror.mcp),
        env: list(envNames).filter((n) => n in mirror.env),
      };
      return previewOf(mirror, await mirrorStore.set(consent));
    };

    windows = new Windows({
      ctx,
      service,
      hostsOf,
      projects: async () => (await projectsContract()?.list())?.map((p) => ({ id: p.id, repos: p.repos })) ?? [],
      selected: async () => {
        const found = await projectsContract()?.selected();
        return found ? { id: found.id, repos: found.repos } : null;
      },
    });
    const ui = windows;

    // Голосовой ввод: сокет ядра (`serve.socket`), вид `voice` и привязка sid -> вкладка. Без права или без `cyborg.sessions` 1.4 голос выключен.
    const tabs = new Map<string, string>();
    const sessionsNow = (): Remote<SessionsV13> | undefined => ctx.contracts.get('cyborg.sessions', 1) as Remote<SessionsV13> | undefined;
    const voice = new Voice({
      ...(ctx.os.socket && { serve: (handler) => ctx.os.socket!.serve(handler) }),
      channel: ctx.views.channel('voice'),
      tab: (sid) => tabs.get(sid),
      refuse: async (tab) => {
        if (!(await ctx.window.focused())) return 'окно Cyborg не в фокусе';
        const sessions = sessionsNow();
        if (typeof sessions?.active !== 'function') return 'плагин sessions не сообщает активную вкладку (нужен cyborg.sessions 1.4)';
        return (await sessions.active()) === tab ? null : 'вкладка этой сессии в Cyborg не активна';
      },
      log: (message, level) => ctx.log(message, level),
    });
    ctx.subscriptions.add(voice);
    const watchActive = (): void => {
      const sessions = sessionsNow();
      if (typeof sessions?.onActive === 'function') void Promise.resolve(sessions.onActive((id) => voice.onActive(id))).then((sub) => ctx.subscriptions.add(sub)).catch(() => undefined);
    };
    watchActive();

    // cyborg.agent: запуск ssh в pty потребителя.
    const agent = makeAgent({
      voice: {
        enabled: voiceOn,
        socketPath: () => voice.socketPath(),
        attach: (sid, sessionId) => void tabs.set(sid, sessionId),
        detach: (sessionId) => {
          for (const [sid, tab] of tabs) if (tab === sessionId) tabs.delete(sid);
        },
      },
      links,
      outcomes,
      ssh,
      service,
      bundle: () => bundle,
      instance,
      projectOf,
      sshVersion: async () => {
        const res = await run('ssh', ['-V'], { timeoutMs: 10_000 }).catch(() => undefined);
        return res ? `${res.stdout}\n${res.stderr}` : undefined;
      },
      env,
      adopt: async (sessionId, binding) => {
        // Поставщик 1.0 - 1.2 `adoptRemote` не даёт: потребитель проверяет, что член есть.
        const sessions = ctx.contracts.get('cyborg.sessions', 1) as Remote<SessionsV13> | undefined;
        if (typeof sessions?.adoptRemote !== 'function') return false;
        await sessions.adoptRemote(sessionId, binding);
        return true;
      },
      log: (message, level) => ctx.log(message, level),
    });
    ctx.subscriptions.add(ctx.contracts.provide('cyborg.agent', '1.2', agent));

    // cyborg.project-settings: секция «Удалённые хосты (SSH)» формы свойств проекта.
    const listeners = new Set<(projectId: string) => void>();
    const settings: ProjectSettings = {
      section: async () => SECTION,
      load: async (projectId) => ({ hosts: projectId === null ? [] : hostsOf(projectId), voiceHosts: projectId === null ? [] : voiceHostsOf(projectId) }),
      validate: async (_projectId, values) => [...hostProblems(values.hosts), ...hostProblems(values.voiceHosts)],
      save: async (projectId, values: SettingsValues) => {
        const list = typeof values.hosts === 'string' ? splitList(values.hosts) : values.hosts;
        const checked = validateHosts(list);
        if (checked === null) throw new Error(hostProblems(list).join('; ') || 'хосты не годятся');
        const voiceList = typeof values.voiceHosts === 'string' ? splitList(values.voiceHosts) : values.voiceHosts;
        const voiceChecked = validateHosts(voiceList);
        if (voiceChecked === null) throw new Error(hostProblems(voiceList).join('; ') || 'хосты голоса не годятся');
        const current = hostsDoc();
        const all: Record<string, unknown> = isRecord(current) ? { ...current } : {};
        if (checked.length > 0) all[projectId] = checked;
        else delete all[projectId];
        // Голос только на хостах проекта: остальные отбрасываются при сохранении.
        const voiceNow = voiceDoc();
        const voiceAll: Record<string, unknown> = isRecord(voiceNow) ? { ...voiceNow } : {};
        const voiceKept = voiceChecked.filter((h) => checked.includes(h));
        if (voiceKept.length > 0) voiceAll[projectId] = voiceKept;
        else delete voiceAll[projectId];
        if (config) await config.set('workspace', { hosts: all, voiceHosts: voiceAll });
        else {
          memory.hosts = all;
          memory.voiceHosts = voiceAll;
        }
        for (const l of listeners) l(projectId);
      },
      onChange: (listener): Subscription => {
        listeners.add(listener);
        return { dispose: () => void listeners.delete(listener) };
      },
    };
    ctx.subscriptions.add(ctx.contracts.provide('cyborg.project-settings', '1.0', settings));

    // cyborg.remote-sessions: те же действия для плагинов поставки. Команды ниже чужим плагинам не открыты: у команды нет отметки «только поставка».
    const control: RemoteSessionsControl = {
      hosts: (projectId) => service.hosts(projectId),
      links: async () => links.list(),
      prepare: (projectId, host, limits) => service.prepare(projectId, host, limits),
      createTask: (projectId, request) => service.createWithPrompt(projectId, request),
      report: (resumeId) => service.report(resumeId),
      close: (resumeId, keep) => service.close(resumeId, keep),
      sleep: (resumeId) => service.sleep(resumeId),
      outcome: async (sid) => outcomes.current(sid),
      fs: (resumeId, op, path) => service.fs(resumeId, op, path),
      search: (resumeId, mode, request) => service.search(resumeId, mode, request),
    };
    ctx.subscriptions.add(ctx.contracts.provide('cyborg.remote-sessions', '1.0', control));

    const reg = (name: string, handler: (...args: unknown[]) => unknown): void => void ctx.subscriptions.add(ctx.commands.register(name, handler));
    reg('remote-sessions.create', (projectId, args) => service.create(projectId, args));
    reg('remote-sessions.create-task', (projectId, args) => service.createWithPrompt(projectId, args));
    reg('remote-sessions.hosts', (projectId) => service.hosts(projectId));
    reg('remote-sessions.prepare', (projectId, host, limits) => service.prepare(projectId, host, limits));
    reg('remote-sessions.report', (resumeId) => service.report(resumeId));
    reg('remote-sessions.discover', (projectId) => service.discover(projectId));
    reg('remote-sessions.history', (projectId) => service.history(projectId));
    reg('remote-sessions.wake', (projectId, host, sid) => service.wake(projectId, host, sid));
    reg('remote-sessions.remove-asleep', (projectId, host, sid) => service.removeAsleep(projectId, host, sid));
    reg('remote-sessions.disk', (projectId, host) => service.disk(projectId, host));
    reg('remote-sessions.purge', (projectId, host, sids, force) => service.purge(projectId, host, sids, force));
    reg('remote-sessions.close', (resumeId, keep) => service.close(resumeId, keep));
    reg('remote-sessions.sleep', (resumeId) => service.sleep(resumeId));
    reg('remote-sessions.outcome', (sid) => outcomes.current(String(sid)));
    reg('remote-sessions.fs', (resumeId, op, path) => service.fs(resumeId, op, path));
    reg('remote-sessions.search', (resumeId, mode, request) => service.search(resumeId, mode, request));
    reg('remote-sessions.launch', (projectId, args) => ui.launch(String(projectId), args));
    reg('remote-sessions.links', () => links.list());
    reg('remote-sessions.open-hosts', () => ui.openHosts());
    reg('remote-sessions.open-mirror', () => ui.openMirror());
    reg('remote-sessions.mirror.preview', () => mirrorPreview());
    reg('remote-sessions.mirror.set', (enabled, seen, mcp, envNames) => mirrorSet(enabled, seen, mcp, envNames));
    reg('remote-sessions.open-launch', () => ui.openLaunch());
    reg('remote-sessions.claude-token.status', () => tokenStore.status());
    reg('remote-sessions.claude-token.set', (token) => tokenStore.set(token));
    reg('remote-sessions.claude-token.clear', () => tokenStore.clear());
    // Подхват при запуске (FR-17005): живые сессии проектов, оставленные на хостах, возвращаются вкладками. Без ожидания: активация плагина ограничена по времени, а хосты могут молчать.
    if (autopickup()) void ui.pickup().then((n) => (n > 0 ? ctx.log(`подхвачено удалённых сессий: ${String(n)}`) : undefined)).catch((error: unknown) => ctx.log(`подхват удалённых сессий: ${String(error)}`, 'warn'));
    ctx.log(`удалённые сессии: демон ${bundle.version}, экземпляр ${instance.slice(0, 8)}`);
    return undefined;
  },
};

export default plugin;
