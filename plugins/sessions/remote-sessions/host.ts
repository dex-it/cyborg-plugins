// Связь с демоном на одном хосте: один долгоживущий `ssh host sh .cyborg/agentd/<версия>/connect.sh` (мост stdio - сокет демона, `ctx.os.process.spawn`, cyborg-harness#260)
// со строчным протоколом JSON, запросы по `rid`. Порт HostLink ai-cyborg (host-link.ts): состояния канала, автопереподключение с растущей паузой до 60 с,
// закрытие без остановки демона. Проверка хоста и установка демона идут короткими `ssh sh -s` (`process.run`).
import { PROTO } from './limits.ts';
import type { AgentdBundle } from './install.ts';
import { installScript } from './install.ts';
import { parsePreflight, PREFLIGHT_SCRIPT, type HostTools } from './preflight.ts';
import { classifySshError, type Ssh, type SshChannel } from './ssh.ts';

export type Msg = { type: string; rid?: number } & Record<string, unknown>;

export type LinkState = 'connecting' | 'online' | 'offline';

/** Паузы переподключения: экспонента до минуты. */
export const RECONNECT_MS = [1000, 2000, 4000, 8000, 16000, 32000, 60000];

/** Таймеры канала: тесты подменяют их, чтобы не ждать минуту. */
export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export const realTimers: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };

const REQUEST_TIMEOUT_MS = 15_000;
const RESTART_ATTEMPTS = 4;

export interface HostDeps {
  host: string;
  ssh: Ssh;
  bundle: AgentdBundle;
  /** Идентификатор экземпляра Cyborg: то же окно после обрыва забирает свои сессии у демона. */
  instance: string;
  /** Есть токен Claude для этого запуска: вход claude на хосте не требуется. */
  claudeToken?: () => Promise<boolean>;
  /** Хост ответил на hello и назвал место на диске: для предупреждения о нехватке места (`remote:disk-low`). */
  onDisk?: (host: string, disk: { free: number; total: number }) => void;
  /** Держать связь и переподключаться, пока у хоста есть сессии этого экземпляра (вкладки). Нет - связь поднимается по запросу и после обрыва не восстанавливается. */
  wanted?: () => boolean;
  /** Состояние канала сменилось: подключён либо обрыв с причиной. */
  onState?: (state: { online: boolean; reason?: string }) => void;
  /** Канал подключён заново после обрыва (не первое подключение). */
  onReconnect?: () => void;
  /** Сообщение демона без `rid` (событие, вывод). */
  onMessage?: (msg: Msg) => void;
  timers?: Timers;
  sleep?: (ms: number) => Promise<void>;
}

/** Хост, канал к демону на нём и запросы к демону. */
export class Host {
  state: LinkState = 'offline';
  home = '';
  tools: HostTools = { gh: false, glab: false };
  /** `claude auth status` на хосте при последней проверке. */
  claudeLoggedIn = false;
  /** Возможности демона сверх версии протокола (`hello.features`): `vars`, `sleep`. */
  features: string[] = [];
  /** Хэш зеркала настройки Claude, лежащего на хосте; null - зеркала нет. */
  config: string | null = null;
  /** Место на диске ~/.cyborg хоста по ответу на hello. */
  disk: { free: number; total: number } | null = null;
  private channel: SshChannel | null = null;
  private connecting: Promise<void> | null = null;
  private readonly pending = new Map<number, { resolve: (m: Msg) => void; reject: (e: Error) => void; timer: unknown }>();
  private rid = 1;
  private attempt = 0;
  private retry: unknown = null;
  private closed = false;
  private everOnline = false;
  /** Операции, идущие сейчас: пока они есть, канал не закрывается. */
  private holds = 0;
  /** Просили закрыть ненужный канал, а он был занят. */
  private idle = false;
  private readonly timers: Timers;
  private readonly deps: HostDeps;

  constructor(deps: HostDeps) {
    this.deps = deps;
    this.timers = deps.timers ?? realTimers;
  }

  get host(): string {
    return this.deps.host;
  }

  /** Связь есть либо устанавливается; отказ - Error с причиной для человека. */
  ensure(): Promise<void> {
    if (this.state === 'online') return Promise.resolve();
    this.connecting ??= this.connect().finally(() => (this.connecting = null));
    return this.connecting;
  }

  /** Операция на хосте из нескольких запросов: канал под ней не закрывает `closeIfIdle` другой операции. */
  async use<T>(work: () => Promise<T>): Promise<T> {
    const unhold = this.hold();
    try {
      return await work();
    } finally {
      unhold();
    }
  }

  /** То же для операции, переживающей вызов (поздний ответ демона): канал занят, пока не вызвана возвращённая функция. */
  hold(): () => void {
    this.holds++;
    return () => {
      this.holds--;
      this.drain();
    };
  }

  /**
   * Канал без вкладок и без сессий, ждущих итог, не нужен (closeIfIdle в ai-cyborg): иначе демон на хосте не выходит по простою, пока открыт Cyborg.
   * Занятый канал закроется, когда освободится.
   */
  closeIfIdle(): void {
    this.idle = true;
    this.drain();
  }

  private drain(): void {
    if (!this.idle || this.holds > 0 || this.pending.size > 0) return;
    this.idle = false;
    if (!(this.deps.wanted?.() ?? false)) this.close();
  }

  /** Совместимость с вызовами «забыть проверку»: сбрасывает канал, следующий `ensure` откроет его заново. */
  reset(): void {
    if (this.state === 'online') {
      this.state = 'offline';
      this.drop();
    }
  }

  private async connect(): Promise<void> {
    this.closed = false;
    this.state = 'connecting';
    this.timers.clear(this.retry);
    try {
      await this.dial();
    } catch (error) {
      this.state = 'offline';
      // Подключение могло начаться из окна, а не из таймера: повтор, снятый выше, иначе потерялся бы.
      this.scheduleRetry();
      throw error;
    }
    this.state = 'online';
    this.attempt = 0;
    const again = this.everOnline;
    this.everOnline = true;
    this.deps.onState?.({ online: true });
    if (again) this.deps.onReconnect?.();
  }

  private async dial(): Promise<void> {
    const { host, ssh, bundle } = this.deps;
    const pre = await ssh.run(host, PREFLIGHT_SCRIPT);
    if (pre.code !== 0) throw new Error(classifySshError(pre.stderr));
    const checked = parsePreflight(pre.stdout, (await this.deps.claudeToken?.()) ?? false);
    if ('missing' in checked) throw new Error(checked.missing.join('; '));
    this.home = checked.home;
    this.tools = checked.tools;
    this.claudeLoggedIn = checked.loggedIn;
    if (!checked.installed.includes(bundle.version)) {
      const done = await ssh.run(host, installScript(bundle));
      if (done.code !== 0) throw new Error(`установка агента на хосте: ${classifySshError(done.stderr)}`);
    }
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => this.timers.set(resolve, ms)));
    for (let attempt = 0; attempt < RESTART_ATTEMPTS; attempt++) {
      const hello = await this.open();
      this.config = typeof hello.config === 'string' ? hello.config : null;
      this.features = Array.isArray(hello.features) ? hello.features.filter((f): f is string => typeof f === 'string') : [];
      const disk = hello.disk as { free?: unknown; total?: unknown } | null | undefined;
      this.disk = disk && Number.isFinite(disk.free) && Number.isFinite(disk.total) ? { free: Number(disk.free), total: Number(disk.total) } : null;
      if (this.disk) this.deps.onDisk?.(this.deps.host, this.disk);
      const sessions = Number(hello.sessions ?? 0);
      const compatible = hello.proto === PROTO;
      if ((hello.version === bundle.version && compatible) || (sessions > 0 && compatible)) return;
      if (sessions > 0) {
        this.drop();
        throw new Error(`на хосте работает демон несовместимой версии с ${String(sessions)} сессиями`);
      }
      // Старый демон без сессий: просим выйти и только потом закрываем канал, следующий клиент поднимет демон из каталога новой версии.
      await this.request({ type: 'shutdown' }).catch(() => undefined);
      this.drop();
      await sleep(300);
    }
    throw new Error('демон на хосте не обновился');
  }

  private async open(): Promise<Msg> {
    const { host, ssh, bundle } = this.deps;
    const channel = await ssh.open(host, `sh .cyborg/agentd/${bundle.version}/connect.sh`);
    this.channel = channel;
    channel.onLine((line) => this.receive(line));
    channel.onExit((_code, stderr) => this.exited(channel, stderr));
    try {
      return await this.request({ type: 'hello', proto: PROTO, instance: this.deps.instance });
    } catch (error) {
      this.drop();
      throw error;
    }
  }

  private drop(): void {
    const channel = this.channel;
    this.channel = null;
    channel?.close();
  }

  private receive(line: string): void {
    let msg: Msg;
    try {
      msg = JSON.parse(line) as Msg;
    } catch {
      // шум профиля оболочки
      return;
    }
    const waiting = typeof msg.rid === 'number' ? this.pending.get(msg.rid) : undefined;
    if (waiting) {
      this.pending.delete(msg.rid as number);
      this.timers.clear(waiting.timer);
      if (msg.type === 'error') waiting.reject(new Error(String(msg.message ?? 'ошибка демона')));
      else waiting.resolve(msg);
      return;
    }
    this.deps.onMessage?.(msg);
  }

  private exited(channel: SshChannel, stderr: string): void {
    if (this.channel !== channel) return;
    this.channel = null;
    const reason = classifySshError(stderr);
    for (const [, p] of this.pending) {
      this.timers.clear(p.timer);
      p.reject(new Error(reason));
    }
    this.pending.clear();
    if (this.state === 'connecting') return;
    this.state = 'offline';
    this.deps.onState?.({ online: false, reason });
    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (this.closed || !(this.deps.wanted?.() ?? false)) return;
    const delay = RECONNECT_MS[Math.min(this.attempt, RECONNECT_MS.length - 1)] as number;
    this.attempt++;
    this.retry = this.timers.set(() => {
      this.ensure().catch((error: Error) => this.deps.onState?.({ online: false, reason: error.message }));
    }, delay);
  }

  /** Один запрос демону по каналу; без связи - отказ «нет связи» (сообщение не теряется молча: вызывающий повторяет после `ensure`). */
  request(msg: Record<string, unknown>, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Msg> {
    const channel = this.channel;
    if (!channel) return Promise.reject(new Error(`нет связи с ${this.deps.host}`));
    const rid = this.rid++;
    return new Promise((resolve, reject) => {
      const timer = this.timers.set(() => {
        this.pending.delete(rid);
        reject(new Error(`хост ${this.deps.host} не ответил за ${String(timeoutMs / 1000)} с`));
      }, timeoutMs);
      this.pending.set(rid, { resolve, reject, timer });
      channel.write(JSON.stringify({ ...msg, rid }));
    });
  }

  /** Пачка запросов по одному каналу (после `ensure`): ответы по порядку сообщений. */
  async rpc(messages: Record<string, unknown>[], timeoutMs = REQUEST_TIMEOUT_MS): Promise<Msg[]> {
    await this.ensure();
    return Promise.all(messages.map((m) => this.request(m, timeoutMs)));
  }

  /** Сообщение без ответа; без связи отбрасывается (false). */
  send(msg: Record<string, unknown>): boolean {
    if (this.state !== 'online' || !this.channel) return false;
    this.channel.write(JSON.stringify(msg));
    return true;
  }

  /** Закрыть канал без переподключения: демон и его сессии на хосте живут дальше. */
  close(): void {
    this.closed = true;
    this.timers.clear(this.retry);
    this.state = 'offline';
    this.drop();
  }
}
