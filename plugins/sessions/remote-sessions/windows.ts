// Окна, запуск на хосте и подхват при запуске: главная часть. Меню (`contributes.menus`) зовёт команды `open-*`, они открывают модальные виды с данными выбранного проекта;
// `remote-sessions.launch` создаёт сессию на хосте и открывает её вкладку у `sessions` (`cyborg.sessions.create` с `resumeId`), подхват (`pickup`) делает то же для живых
// сессий проекта, оставленных на хостах. Всё, что требует ssh, делает RemoteService; здесь - связь с окном и вкладками.
import type { PluginContext, Remote } from '@cyborg-harness/contracts';
import type { SessionsV13 } from '@cyborg-plugins/contracts';
import { basename, type DiskOpen, type LaunchOpen, type LaunchReply } from './dialogs.ts';
import { formatBytes, lowSpace, type DiskSpace } from './host-disk.ts';
import type { RemoteInfo, RemoteService } from './service.ts';

/** Идентификатор агента `sessions`: плагин, отдающий `cyborg.agent` для SSH-хостов. */
export const AGENT_ID = 'remote-sessions';

export interface WindowsDeps {
  ctx: PluginContext;
  service: RemoteService;
  /** Хосты проекта (из config). */
  hostsOf(projectId: string): string[];
  /** Все проекты и хосты у каждого: подхват проходит по ним. */
  projects(): Promise<{ id: string; repos: readonly string[] }[]>;
  selected(): Promise<{ id: string; repos: readonly string[] } | null>;
}

const sessionsOf = (ctx: PluginContext): Remote<SessionsV13> | undefined => ctx.contracts.get('cyborg.sessions', 1) as Remote<SessionsV13> | undefined;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class Windows {
  private readonly deps: WindowsDeps;
  private readonly lowWarned = new Set<string>();

  constructor(deps: WindowsDeps) {
    this.deps = deps;
  }

  private async project(): Promise<{ id: string; repos: readonly string[]; hosts: string[] }> {
    const selected = await this.deps.selected();
    if (!selected) throw new Error('Не выбран проект');
    const hosts = this.deps.hostsOf(selected.id);
    if (hosts.length === 0) throw new Error('У проекта нет удалённых хостов: добавьте их в свойствах проекта (секция «Удалённые хосты (SSH)»)');
    return { ...selected, hosts };
  }

  /** menu:host-disk. */
  async openDisk(): Promise<void> {
    const project = await this.project();
    const data: DiskOpen = { projectId: project.id, hosts: project.hosts };
    await this.deps.ctx.views.modal('host-disk', { title: 'Место на хостах', data, size: { width: 920, height: 520 } });
  }

  /** menu:claude-token. */
  async openToken(): Promise<void> {
    await this.deps.ctx.views.modal('claude-token', { title: 'Вход Claude на хостах', size: { width: 560, height: 420 } });
  }

  /** Окно «Настройка Claude на хостах»: что уйдёт на хост и выбор человека (FR-17017). */
  async openMirror(): Promise<void> {
    await this.deps.ctx.views.modal('mirror', { title: 'Настройка Claude на хостах', size: { width: 760, height: 620 } });
  }

  /** Меню запуска на хосте. */
  async openLaunch(): Promise<void> {
    const project = await this.project();
    const data: LaunchOpen = { projectId: project.id, hosts: project.hosts, repos: project.repos.map((path) => ({ path, label: basename(path) })) };
    await this.deps.ctx.views.modal('host-launch', { title: 'Новая удалённая сессия', data, size: { width: 560, height: 420 } });
  }

  /** `remote:disk-low`: хост ответил на hello малым местом - одно предупреждение на хост за запуск плагина, окно «Место на хостах» открывается с этим хостом. */
  lowSpace(host: string, disk: DiskSpace): void {
    if (this.lowWarned.has(host) || !lowSpace(disk)) return;
    this.lowWarned.add(host);
    void (async () => {
      const projects = await this.deps.projects();
      const owner = projects.find((p) => this.deps.hostsOf(p.id).includes(host));
      const warning = `На ${host} мало места: свободно ${formatBytes(disk.free)}. Удалите ненужные сессии.`;
      this.deps.ctx.log(warning, 'warn');
      if (!owner) return;
      const data: DiskOpen = { projectId: owner.id, hosts: this.deps.hostsOf(owner.id), host, warning };
      await this.deps.ctx.views.modal('host-disk', { title: 'Место на хостах', data, size: { width: 920, height: 520 } });
    })().catch((error: unknown) => this.deps.ctx.log(`предупреждение о месте на ${host} не показано: ${messageOf(error)}`, 'warn'));
  }

  /** Вкладка сессии `sessions` для удалённой сессии: рабочий каталог - репозиторий проекта (по нему `sessions` узнаёт проект), остальные репозитории - дополнительные. */
  private async openTab(info: RemoteInfo): Promise<string> {
    const sessions = sessionsOf(this.deps.ctx);
    if (!sessions || typeof sessions.create !== 'function') throw new Error('вкладку открывает плагин sessions: его нет или он старой версии');
    const [cwd, ...rest] = info.dirs;
    if (cwd === undefined) throw new Error('у сессии нет репозиториев проекта');
    const opened = await sessions.create({ cwd, ...(rest.length > 0 && { addDirs: rest }), agent: AGENT_ID, resumeId: info.resumeId });
    return opened.sessionId;
  }

  /** Запуск на хосте: клоны и `claude` под демоном, затем вкладка с терминалом (`launch({ resumeId })`). */
  async launch(projectId: string, args: unknown): Promise<LaunchReply> {
    const info = await this.deps.service.create(projectId, args);
    const sessionId = await this.openTab(info).catch(async (error: unknown) => {
      // Сессия на хосте создана, вкладки нет: человеку нужен выход, а не брошенная сессия, поэтому отказ называет resumeId, по которому её можно открыть из «Истории».
      throw new Error(`сессия ${info.sid.slice(0, 8)} создана на ${info.host}, но вкладка не открыта: ${messageOf(error)}. Её можно продолжить из «Истории» проекта`);
    });
    return { resumeId: info.resumeId, sessionId, host: info.host, notes: info.notes ?? [] };
  }

  /**
   * Подхват при запуске: живые сессии проекта на его хостах, не занятые другим окном, возвращаются вкладками (`remote:discover` + создание вкладки в ai-cyborg).
   * Один сбой не мешает остальным; хост, не ответивший, записан в журнал. Повторный вызов открыл бы вкладки ещё раз, поэтому плагин зовёт его один раз за запуск.
   */
  async pickup(): Promise<number> {
    let opened = 0;
    for (const project of await this.deps.projects()) {
      if (this.deps.hostsOf(project.id).length === 0) continue;
      let found;
      try {
        found = await this.deps.service.discover(project.id);
      } catch (error) {
        this.deps.ctx.log(`подхват удалённых сессий проекта ${project.id}: ${messageOf(error)}`, 'warn');
        continue;
      }
      for (const lost of found.unreachable) this.deps.ctx.log(`подхват: хост ${lost.host} не ответил: ${lost.reason}`, 'warn');
      for (const info of found.sessions) {
        try {
          await this.openTab(info);
          opened++;
        } catch (error) {
          this.deps.ctx.log(`подхват сессии ${info.sid.slice(0, 8)} на ${info.host}: ${messageOf(error)}`, 'warn');
        }
      }
    }
    return opened;
  }
}
