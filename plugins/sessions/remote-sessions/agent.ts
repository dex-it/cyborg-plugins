// cyborg.agent для удалённых сессий: `launch` описывает запуск `ssh -tt <хост> ... client.sh attach <sid>` - терминалом сессии становится pty потребителя,
// ввод и вывод идут через него; сессия на хосте живёт под демоном и переживает обрыв (новый `launch` с тем же `resumeId` подхватывает её).
// События (`watch`) читаются опросом файла хуков на хосте: потокового процесса у плагина нет (cyborg-harness#260).
import type { AgentEvent, HistoryEntry, LaunchRequest, LaunchSpec, Subscription } from '@cyborg-harness/contracts';
import type { AgentWithDelete } from '@cyborg-plugins/contracts';
import type { ProjectView } from './args.ts';
import { remoteGate, STOP_QUIET_MS, translate, waitAfterStop, wholeLines, type HookEvent, type RemoteGate } from './events.ts';
import type { AgentdBundle } from './install.ts';
import type { Outcomes } from './outcome.ts';
import type { RemoteService } from './service.ts';
import { SSH_PTY_PINNED, type Ssh } from './ssh.ts';

/** Скрипт запуска без цели: закреплён правилом `launch` манифеста; печатает причину и выходит кодом 2. */
export const NO_TARGET_SCRIPT = "echo 'remote-sessions: не выбрана удалённая сессия: создайте её командой remote-sessions.create и откройте по resumeId' >&2; exit 2";

export const POLL_MS = 2000;
/** Тишина хуков, после которой удалённой вкладке отдают ввод: чужой Stop-хук мог продолжить ход, а запрос разрешения - ещё не доехать. */
export const INPUT_QUIET_MS = 2000;

/**
 * Связь с хостом по вкладкам: опрос событий (`watch`) идёт `ssh` раз в 2 секунды, и ответ 255 (отказ, обрыв, срок) значит «связи нет», любой другой - есть.
 * В ai-cyborg признак ставил долгоживущий канал (`link: offline` у вкладки в `list_sessions`); здесь его читает `sessions` командой `remote-sessions.links`.
 */
export class Links {
  private readonly offline = new Set<string>();
  /** Сессия на хосте: вкладки, ради которых держится канал, и хосты, чей канал сейчас оборван. */
  private readonly hostOf = new Map<string, string>();
  private readonly down = new Set<string>();

  /** Вкладка сессии `sid` открыта на хосте `host`. */
  track(sid: string, host: string): void {
    this.hostOf.set(sid, host);
  }

  /** У хоста есть вкладки этого экземпляра: канал надо держать и переподключать. */
  wanted(host: string): boolean {
    for (const h of this.hostOf.values()) if (h === host) return true;
    return false;
  }

  /** Состояние канала к хосту: оборван - все его вкладки `link: offline`. */
  channel(host: string, online: boolean): void {
    if (online) this.down.delete(host);
    else this.down.add(host);
  }

  /** Итог последнего обращения к хосту сессии `sid`. */
  seen(sid: string, online: boolean): void {
    if (online) this.offline.delete(sid);
    else this.offline.add(sid);
  }

  forget(sid: string): void {
    this.offline.delete(sid);
    this.hostOf.delete(sid);
  }

  /** Сессии, чей хост не отвечал в последний раз либо чей канал к хосту оборван. */
  list(): string[] {
    const out = new Set(this.offline);
    for (const [sid, host] of this.hostOf) if (this.down.has(host)) out.add(sid);
    return [...out];
  }
}

interface Tracked {
  host: string;
  sid: string;
  /** Подхват живой сессии: прошлое уже показано, события идут с конца файла. */
  fromEnd: boolean;
  input: Input;
}

/** Признак ввода (cyborg.agent 1.2): считается по строкам, которые читает `watch`; без подписки на события он всегда `false`. */
interface Input {
  readonly gate: RemoteGate;
  readonly listeners: Set<(accepts: boolean) => void>;
  accepts: boolean;
  /** Когда прочитана последняя строка хука. */
  lineAt: number;
  /** Прочитать файл ещё раз, начиная не раньше этого вызова. */
  fresh?: (() => Promise<void>) | undefined;
}

const publish = (input: Input, accepts: boolean): void => {
  if (input.accepts === accepts) return;
  input.accepts = accepts;
  for (const listener of input.listeners) listener(accepts);
};

export interface AgentDeps {
  ssh: Ssh;
  service: RemoteService;
  bundle(): AgentdBundle;
  instance: string;
  /** Проект, которому принадлежит каталог (по репозиториям); нет - undefined. */
  projectOf(cwd: string): Promise<ProjectView | undefined>;
  /** Версия ssh для `facts`: вывод `ssh -V` либо undefined, если ssh не найден. */
  sshVersion(): Promise<string | undefined>;
  /** Окружение процесса ssh из названного в правиле `launch` (`SSH_AUTH_SOCK`). */
  env(): Promise<Record<string, string>>;
  /** Привязывает удалённую сессию к вкладке `sessions`: токен MCP демона принимается вместо выданного. Нет `cyborg.sessions` 1.3 - false. */
  adopt(
    sessionId: string,
    binding: {
      host: string;
      sid: string;
      token: string;
      roots?: readonly string[];
    },
  ): Promise<boolean>;
  log?(message: string, level?: 'warn'): void;
  /** Голосовой ввод (FR голоса, #80): включён ли для хоста, сокет ядра для `ssh -R` и привязка sid -> вкладка. Нет - голоса нет. */
  voice?: {
    enabled(host: string): boolean;
    socketPath(): Promise<string | null>;
    attach(sid: string, sessionId: string): void;
    detach(sessionId: string): void;
  };
  pollMs?: number;
  /** Тишина перед вводом, мс (`INPUT_QUIET_MS`). */
  quietMs?: number;
  /** Куда записывать связь вкладок с хостом. */
  links?: Links;
  /** Судьба сессии после выхода терминала: итог лимита, сон. */
  outcomes?: Pick<Outcomes, 'attached' | 'detached'>;
}

/** Сколько хвоста файла событий читается при подхвате: как догон демона (EVENTS_TAIL_BYTES). */
const PICKUP_TAIL_BYTES = 64 * 1024;

const parseHook = (line: string): HookEvent | undefined => {
  try {
    return JSON.parse(line) as HookEvent;
  } catch {
    return undefined;
  }
};

const MCP_TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** Порт сервера MCP `sessions`: он слушает только 127.0.0.1 (право `serve` ядра). */
const MCP_URL = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/mcp$/;
/** Предел длины пути unix-сокета (sun_path). */
const SUN_PATH_MAX = 107;

const randomHex = (bytes: number): string => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');

export function makeAgent(deps: AgentDeps): AgentWithDelete {
  const tracked = new Map<string, Tracked>();
  /** Хосты, не ответившие на последний `history` каталога. */
  const unreachable = new Map<string, readonly { host: string; reason: string }[]>();
  const poll = deps.pollMs ?? POLL_MS;
  const inputQuiet = deps.quietMs ?? INPUT_QUIET_MS;
  const eventsPath = (sid: string): string => `.cyborg/sessions/${sid}/events.jsonl`;

  return {
    async facts() {
      const out = await deps.sshVersion();
      const version = out !== undefined ? /OpenSSH_(\d+(?:\.\d+)*)/.exec(out)?.[1] : undefined;
      return {
        id: 'claude-code-ssh',
        title: 'Claude Code на SSH-хосте',
        found: out !== undefined,
        ...(version !== undefined && { version }),
        capabilities: { resume: true, history: true, events: true, input: true },
      };
    },

    async launch(request: LaunchRequest): Promise<LaunchSpec> {
      // Хост сессии находит служба (запомненный или опросом хостов проектов): сессия на хосте вне списка проектов недостижима.
      const target = await deps.service.locate(request.resumeId);
      if (!target) {
        // Без цели терминал печатает причину и выходит: вызов не падает, потому что запуск без resumeId допустим по контракту.
        return { program: '$SHELL', args: ['-lc', NO_TARGET_SCRIPT], cwd: request.cwd, env: {} };
      }
      const host = target.host;
      // Канал нельзя закрыть между проверкой сессии и пробуждением: его ещё не держит ни одна вкладка.
      const { item, token, fromEnd } = await host.use(async () => {
        await host.ensure();
        const list = await host.request({ type: 'list' });
        const item = (Array.isArray(list.sessions) ? (list.sessions as Record<string, unknown>[]) : []).find((s) => s.sid === target.sid);
        if (!item) throw new Error(`сессия ${target.sid.slice(0, 8)} не найдена на ${target.alias}`);
        let token: string | undefined = typeof item.token === 'string' && MCP_TOKEN.test(item.token) ? item.token : undefined;
        if (item.asleep !== true) return { item, token, fromEnd: true };
        // Спящую сначала будят: процесс claude --resume поднимает демон, терминал потом подключается к нему. Токен MCP у разбуженной новый.
        token = request.tools ? deps.service.token() : undefined;
        await deps.service.wakeSession(host, target.sid, (item.dirs as string[] | undefined) ?? [], String(item.cwd), token);
        return { item, token, fromEnd: false };
      });
      // Каталоги клонов на хосте (рабочий первым): `sessions` отдаёт их в `SessionInfo.remote.roots` (cyborg.sessions 1.4).
      const cwd = String(item.cwd);
      // Размер pty на хосте (подхват живой): вкладка открывается в нём, иначе экран claude из догона ляжет в чужую ширину. Поле сверх `LaunchSpec`.
      const sized = fromEnd && Number.isInteger(item.cols) && Number.isInteger(item.rows) ? { size: { cols: Number(item.cols), rows: Number(item.rows) } } : {};
      const roots = [cwd, ...(Array.isArray(item.clones) ? (item.clones as string[]) : []).filter((r) => r !== cwd)];
      deps.links?.track(target.sid, target.alias);
      deps.outcomes?.attached(target.sid);
      tracked.set(request.sessionId, {
        host: target.alias,
        sid: target.sid,
        fromEnd,
        input: { gate: remoteGate(), listeners: new Set(), accepts: false, lineAt: 0 },
      });
      const remote = `sh .cyborg/agentd/${deps.bundle().version}/client.sh attach ${target.sid} ${deps.instance}`;
      const env = await deps.env();
      // Туннель MCP (FR-17007): `ssh -R` выводит сервер `sessions` на сокет хоста, демон гонит туда запросы агента. Токен удалённой сессии выбрал демон:
      // `sessions` принимает его вместо выданного (cyborg.sessions 1.3). Без токена, порта или привязки сессия идёт без MCP, терминал при этом работает.
      const port = request.tools ? Number(MCP_URL.exec(request.tools.url)?.[1]) : NaN;
      // Два сокета в ~/.cyborg/run: `mcp-` выводит `ssh -R` (сервер MCP), `fwd-` слушает клиент attach и отдаёт демону (прокси демона берёт его из hello.fwd).
      // Между ними клиент подставляет Host сервера: ядро отвечает 421 на любой другой.
      const id = randomHex(8);
      const upstream = `${host.home}/.cyborg/run/mcp-${id}.sock`;
      const fwd = `${host.home}/.cyborg/run/fwd-${id}.sock`;
      const forwards: string[] = [];
      let command = remote;
      if (request.tools && token !== undefined && port > 0 && port < 65536 && new TextEncoder().encode(upstream).length <= SUN_PATH_MAX) {
        if (
          await deps
            .adopt(request.sessionId, {
              host: target.alias,
              sid: target.sid,
              token,
              roots,
            })
            .catch((error: unknown) => (deps.log?.(`токен MCP удалённой сессии не принят: ${String(error)}`, 'warn'), false))
        ) {
          forwards.push('-R', `${upstream}:127.0.0.1:${String(port)}`);
          command += ` --fwd=${fwd} --upstream=${upstream} --mcp-port=${String(port)}`;
        }
      } else if (request.tools) deps.log?.(`сессия ${target.sid.slice(0, 8)} идёт без MCP: нет токена демона или адрес сервера не 127.0.0.1`, 'warn');
      // Голос: `ssh -R mic-<id>.sock:<сокет ядра>` выводит микрофон окна на хост, клиент attach называет сокет демону (hello.mic). Только для хостов с включённым голосом в свойствах проекта.
      if (deps.voice?.enabled(target.alias)) {
        const local = await deps.voice.socketPath();
        const mic = `${host.home}/.cyborg/run/mic-${id}.sock`;
        // «:» и пробел в пути ломают описание -R; длинный путь не влезает в sun_path на хосте.
        if (local && /^[^:\s]+$/.test(local) && new TextEncoder().encode(mic).length <= SUN_PATH_MAX) {
          forwards.push('-R', `${mic}:${local}`);
          command += ` --mic=${mic}`;
          deps.voice.attach(target.sid, request.sessionId);
        } else deps.log?.(`сессия ${target.sid.slice(0, 8)} идёт без голоса: сокет ядра недоступен или путь не годится для ssh -R`, 'warn');
      }
      if (forwards.length > 0) {
        return { program: 'ssh', args: [...SSH_PTY_PINNED.slice(0, -1), ...forwards, '--', target.alias, command], cwd: request.cwd, env, ...sized };
      }
      return { program: 'ssh', args: [...SSH_PTY_PINNED, target.alias, remote], cwd: request.cwd, env, ...sized };
    },

    watch(sessionId: string, listener: (event: AgentEvent) => void): Subscription {
      const t = tracked.get(sessionId);
      if (!t) return { dispose: () => undefined };
      const quiet = waitAfterStop(listener, STOP_QUIET_MS);
      let offset: number | undefined = t.fromEnd ? undefined : 0;
      let cwd: string | undefined;
      let closed = false;
      let running: Promise<void> | undefined;
      const file = eventsPath(t.sid);
      /**
       * Подхват: из прошлого берётся только то, что действует и сейчас, - каталог сессии (она могла уйти в worktree) и вопрос человеку, после которого
       * событий не было: он всё ещё ждёт ответа и объявляется. Остальное прошлое уже показано.
       */
      const catchUp = async (size: number): Promise<void> => {
        if (size === 0) return;
        const res = await deps.ssh.exec(t.host, `head -c ${String(size)} ${file} | tail -c ${String(PICKUP_TAIL_BYTES)}`);
        if (res.code !== 0 || closed) return;
        const past = remoteGate();
        let question: HookEvent | undefined;
        let dir: string | undefined;
        for (const line of wholeLines(res.stdout).lines) {
          const hook = parseHook(line);
          if (!hook) continue;
          past.note(hook);
          if (hook.cwd) dir = hook.cwd;
          if (hook.hook_event_name === 'Notification' && translate(hook, hook.cwd).length > 0) question = hook;
        }
        if (dir !== undefined) {
          cwd = dir;
          quiet.listener({ type: 'cwd', cwd: dir });
        }
        if (!question || !past.asking()) return;
        t.input.gate.note(question);
        for (const event of translate(question, question.cwd)) quiet.listener(event);
      };
      const read = async (): Promise<void> => {
        if (closed) return;
        if (offset === undefined) {
          const size = await deps.ssh.exec(t.host, `wc -c < ${file}`);
          deps.links?.seen(t.sid, size.code !== 255);
          const n = Number(size.stdout.trim());
          if (size.code !== 0 || !Number.isInteger(n)) return publish(t.input, false);
          offset = n;
          await catchUp(n);
        }
        const res = await deps.ssh.exec(t.host, `tail -c +${String(offset + 1)} ${file}`);
        if (!closed) deps.links?.seen(t.sid, res.code !== 255);
        // Без связи, что делает сессия, неизвестно: ввод не принимается.
        if (res.code !== 0 || closed) return publish(t.input, false);
        const { lines, bytes } = wholeLines(res.stdout);
        offset += bytes;
        for (const line of lines) {
          const hook = parseHook(line);
          if (!hook) continue;
          // Любое событие хука, даже не дошедшее до контракта, значит «сессия не молчит». Кроме конца субагента: служебные приходят и после Stop.
          if (hook.hook_event_name !== 'SubagentStop') quiet.touch();
          t.input.gate.note(hook);
          t.input.lineAt = Date.now();
          for (const event of translate(hook, cwd)) {
            if (event.type === 'cwd') cwd = event.cwd;
            quiet.listener(event);
          }
        }
        publish(t.input, t.input.gate.open() && Date.now() - t.input.lineAt >= inputQuiet);
      };
      // Одно чтение за раз: повторный опрос поверх медленного ssh не нужен.
      const tick = (): Promise<void> => (running ??= read().finally(() => (running = undefined)));
      t.input.fresh = async () => {
        await running?.catch(() => undefined);
        await tick();
      };
      const timer = setInterval(() => void tick().catch(() => undefined), poll);
      void tick().catch(() => undefined);
      return {
        dispose: () => {
          closed = true;
          t.input.fresh = undefined;
          publish(t.input, false);
          deps.links?.forget(t.sid);
          clearInterval(timer);
          quiet.dispose();
        },
      };
    },

    async acceptsInput(sessionId: string): Promise<boolean> {
      const t = tracked.get(sessionId);
      if (!t?.input.fresh) return false;
      const failed = await t.input.fresh().then(
        () => false,
        () => true,
      );
      return !failed && tracked.get(sessionId) === t && t.input.accepts;
    },

    onInput(sessionId: string, listener: (accepts: boolean) => void): Subscription {
      const input = tracked.get(sessionId)?.input;
      listener(input?.accepts ?? false);
      input?.listeners.add(listener);
      return { dispose: () => void input?.listeners.delete(listener) };
    },

    async ended(sessionId, exit) {
      const t = tracked.get(sessionId);
      if (t) {
        publish(t.input, false);
        deps.links?.forget(t.sid);
      }
      tracked.delete(sessionId);
      deps.voice?.detach(sessionId);
      // -1 - терминал так и не запустился. Другая вкладка той же сессии смотрит за ней сама.
      if (t && exit.code !== -1 && ![...tracked.values()].some((x) => x.sid === t.sid)) deps.outcomes?.detached(t.sid, t.host);
      if (exit.code === 127) return { kind: 'notFound', message: 'ssh не найден в PATH' };
      return null;
    },

    async history(cwd: string): Promise<HistoryEntry[]> {
      const project = await deps.projectOf(cwd);
      unreachable.delete(cwd);
      if (!project || project.hosts.length === 0) return [];
      const found = await deps.service.historyOf(project, true);
      unreachable.set(cwd, found.unreachable);
      // «Сессии проекта» спрашивают каждый репозиторий отдельно: сессия принадлежит репозиторию своего запуска, иначе она повторялась бы по числу репозиториев.
      const own = project.repos.includes(cwd) ? found.entries.filter((e) => e.cwd === cwd) : found.entries;
      // `host` сверх контракта: вид «Сессии проекта» плагина sessions показывает его и ищет по нему.
      return own.map(({ id, cwd: dir, title, updated, host }) => ({ id, cwd: dir, title, updated, host }));
    },

    // Не команда: команду нельзя закрыть от сторонних плагинов, а член - можно.
    deleteHistory: (cwd, ids) => deps.service.deleteHistory(cwd, ids),
    historyUnreachable: async (cwd) => unreachable.get(cwd) ?? [],
  };
}
