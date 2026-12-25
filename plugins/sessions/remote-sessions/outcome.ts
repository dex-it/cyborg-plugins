// Чем кончилась удалённая сессия, пока на неё никто не смотрел: итог лимита и сбоя запуска, сон, выход claude. Терминал вкладки - отдельный `ssh`, и после его
// выхода (или без вкладки вовсе: подхват при запуске) судьбу сессии читает плагин своим каналом: `list`, а у вышедшей - `attach`, на который демон шлёт `ended` и `exit`.
// Итог принимает `sessions` (`sessions.remote-outcome` называет только сессию, сам итог берётся командой `remote-sessions.outcome`), и только после этого `ack`
// стирает его на хосте. В ai-cyborg всё это приходило по тому же долгоживущему каналу.
import { realTimers, type Host, type Msg, type Timers } from './host.ts';
import { closeText, hostCleanup, hostText } from './service.ts';

/** Как часто спрашивается сессия, чей терминал вышел, а судьба ещё не решена: жива на хосте или итог не принят. */
export const OUTCOME_POLL_MS = 5000;
/** Предел паузы после сбоев подряд (нет связи, итог не принят), в тактах опроса: минута, как у переподключения канала. */
const MAX_SKIP = 12;

export interface RemoteOutcome {
  /** `ended` - демон закрыл по лимиту или сбою запуска, `slept` - уснула по простою, `closed` - уборка после close кончилась позже, чем её ждали. */
  kind: 'ended' | 'slept' | 'closed';
  host: string;
  reason?: string;
  /** Отказ уборки клонов с путями на хосте. */
  refusal?: string;
}

export interface OutcomeDeps {
  host(alias: string): Host;
  /** Отдать итог `sessions`; отказ - итог не принят и остаётся на хосте. */
  tell(sid: string, outcome: RemoteOutcome): Promise<unknown>;
  /** Окно человеку: отказ уборки должен быть виден и при выключенных уведомлениях. */
  warn(title: string, message: string): void;
  log?(message: string): void;
  timers?: Timers;
  pollMs?: number;
}

interface Pending {
  readonly alias: string;
  /** Сбои подряд и сколько тактов опроса пропустить из-за них. */
  failures: number;
  skip: number;
}

export class Outcomes {
  private readonly deps: OutcomeDeps;
  private readonly timers: Timers;
  private readonly pending = new Map<string, Pending>();
  private readonly running = new Map<string, Promise<void>>();
  /** Что демон прислал на `attach` вышедшей сессии. */
  private readonly reading = new Map<string, { ended?: Msg; exit?: Msg }>();
  /** Сессии, которые сейчас закрывает сам плагин: их итог даёт ответ на `close`. */
  private readonly closingNow = new Set<string>();
  /** Итог принят, а `ack` ещё мог не дойти: второй раз его не отдают. */
  private readonly told = new Set<string>();
  private readonly warned = new Set<string>();
  /** Сессии, которые плагин усыпляет ради перезапуска вкладки: их сон - не итог. */
  private readonly restarting = new Set<string>();
  /** Итоги, отдаваемые `sessions` прямо сейчас: отсюда он их и читает. */
  private readonly offered = new Map<string, RemoteOutcome>();
  private timer: unknown = null;
  private disposed = false;

  constructor(deps: OutcomeDeps) {
    this.deps = deps;
    this.timers = deps.timers ?? realTimers;
  }

  /** Терминал вкладки вышел: сессия на хосте могла кончиться, уснуть или жить дальше. */
  detached(sid: string, alias: string): void {
    if (this.closingNow.has(sid)) return;
    void this.found(sid, alias);
  }

  /** Сессию снова открывают вкладкой: всё о прошлом круге забыто. */
  attached(sid: string): void {
    this.pending.delete(sid);
    this.told.delete(sid);
    this.warned.delete(sid);
    this.restarting.delete(sid);
  }

  /** Плагин усыпляет сессию ради перезапуска (FR-21016): вкладка остаётся и будит её. Вызов результата - сон не состоялся. */
  sleeping(sid: string): () => void {
    this.restarting.add(sid);
    return () => void this.restarting.delete(sid);
  }

  /** Итог, который сейчас принимает `sessions`; другого времени у него нет. */
  current(sid: string): RemoteOutcome | undefined {
    return this.offered.get(sid);
  }

  /** Спросить о сессии сейчас; не вышло или она жива - спросить позже. */
  found(sid: string, alias: string): Promise<void> {
    if (this.disposed || this.closingNow.has(sid)) return Promise.resolve();
    if (this.pending.get(sid)?.alias !== alias) this.pending.set(sid, { alias, failures: 0, skip: 0 });
    this.schedule();
    return this.check(sid);
  }

  /** Плагин сам закрывает сессию. Вызов результата снимает отметку; `failed` - закрытие не состоялось, и о сессии спрашивают дальше. */
  closing(sid: string, alias: string): (failed: boolean) => void {
    this.closingNow.add(sid);
    this.pending.delete(sid);
    return (failed) => {
      this.closingNow.delete(sid);
      if (failed) void this.found(sid, alias);
    };
  }

  /** Отказ уборки - одним окном на сессию. */
  refused(alias: string, sid: string, text: string): void {
    if (this.warned.has(sid)) return;
    this.warned.add(sid);
    this.deps.warn(`Сессия ${sid.slice(0, 8)} на ${alias}`, text);
  }

  /** Уборка кончилась позже, чем её ждал вызвавший `close`. */
  async late(sid: string, alias: string, refusal: string | undefined): Promise<void> {
    await this.tell(sid, { kind: 'closed', host: alias, ...(refusal !== undefined && { refusal }) });
  }

  private async tell(sid: string, outcome: RemoteOutcome): Promise<void> {
    this.offered.set(sid, outcome);
    try {
      await this.deps.tell(sid, outcome);
    } finally {
      if (this.offered.get(sid) === outcome) this.offered.delete(sid);
    }
  }

  /** Сообщение демона без `rid`. */
  message(msg: Msg): void {
    const got = typeof msg.sid === 'string' ? this.reading.get(msg.sid) : undefined;
    if (!got) return;
    if (msg.type === 'ended') got.ended = msg;
    else if (msg.type === 'exit') got.exit = msg;
  }

  /** Канал к хосту нужен, пока на нём есть сессия без решённой судьбы. */
  wanted(alias: string): boolean {
    for (const p of this.pending.values()) if (p.alias === alias) return true;
    return false;
  }

  reconnected(alias: string): void {
    for (const [sid, p] of this.pending) if (p.alias === alias) void this.check(sid);
  }

  dispose(): void {
    this.disposed = true;
    this.timers.clear(this.timer);
    this.pending.clear();
  }

  private schedule(): void {
    if (this.disposed || this.timer !== null || this.pending.size === 0) return;
    this.timer = this.timers.set(() => {
      this.timer = null;
      for (const [sid, entry] of this.pending) {
        if (entry.skip > 0) entry.skip--;
        else void this.check(sid);
      }
      this.schedule();
    }, this.deps.pollMs ?? OUTCOME_POLL_MS);
  }

  /** Одна проверка сессии за раз; сбой (нет связи, итог не принят) оставляет её в очереди. */
  private check(sid: string): Promise<void> {
    let run = this.running.get(sid);
    if (!run) {
      run = this.look(sid)
        .then(() => this.succeeded(sid))
        .catch((error: unknown) => this.failed(sid, error))
        .finally(() => this.running.delete(sid));
      this.running.set(sid, run);
    }
    return run;
  }

  private succeeded(sid: string): void {
    const entry = this.pending.get(sid);
    if (entry) entry.failures = entry.skip = 0;
  }

  /** В журнал - только первый сбой подряд: опрос повторяется, пока связи нет. */
  private failed(sid: string, error: unknown): void {
    const entry = this.pending.get(sid);
    if (!entry) return;
    if (entry.failures === 0) this.deps.log?.(`итог удалённой сессии ${sid.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`);
    entry.skip = Math.min(2 ** entry.failures, MAX_SKIP);
    entry.failures++;
  }

  private async look(sid: string): Promise<void> {
    const entry = this.pending.get(sid);
    if (!entry) return;
    const host = this.deps.host(entry.alias);
    await host.ensure();
    const list = await host.request({ type: 'list' });
    // Пока шёл запрос, сессию могли открыть или начать закрывать.
    if (this.pending.get(sid) !== entry) return;
    const item = (Array.isArray(list.sessions) ? (list.sessions as Record<string, unknown>[]) : []).find((s) => s.sid === sid);
    // Записи нет - вышедшую уже снял тот, кто её видел; занята - её ведёт другое окно.
    if (!item || item.busy === true) return this.done(sid, entry);
    if (item.asleep === true) {
      if (!this.restarting.has(sid)) await this.tell(sid, { kind: 'slept', host: entry.alias });
      return this.done(sid, entry);
    }
    if (item.exited === true) await this.collect(host, sid, entry);
  }

  private done(sid: string, entry: Pending): void {
    if (this.pending.get(sid) !== entry) return;
    this.pending.delete(sid);
    // Канал, державшийся ради этого итога, без вкладок больше не нужен.
    if (!this.wanted(entry.alias)) this.deps.host(entry.alias).closeIfIdle();
  }

  private async collect(host: Host, sid: string, entry: Pending): Promise<void> {
    const got: { ended?: Msg; exit?: Msg } = {};
    this.reading.set(sid, got);
    try {
      await host.request({ type: 'attach', sid, outFrom: Number.MAX_SAFE_INTEGER, evFrom: Number.MAX_SAFE_INTEGER });
      // Демон отвечает по порядку: ответ на следующий запрос приходит после всего, что он послал на attach.
      await host.request({ type: 'list' });
    } finally {
      this.reading.delete(sid);
    }
    const kept = hostCleanup(got.ended ? got.ended.cleanup : { kept: got.exit?.kept }).kept;
    const refusal = kept.length > 0 ? closeText(sid.slice(0, 8), entry.alias, { removed: [], kept }) : undefined;
    if (got.ended) {
      if (!this.told.has(sid)) {
        await this.tell(sid, { kind: 'ended', host: entry.alias, reason: hostText(got.ended.reason), ...(refusal !== undefined && { refusal }) });
        this.told.add(sid);
      }
      // Связь оборвалась перед ack - сессия остаётся в очереди, и ack уйдёт со следующей проверкой.
      if (!host.send({ type: 'ack', sid })) return;
    }
    if (refusal !== undefined) this.refused(entry.alias, sid, refusal);
    this.done(sid, entry);
  }
}
