// Переменные окружения дочерних процессов Cyborg: определения, выбор, значения в памяти. Порт класса ManagedEnv из src/main/managed-env.ts ai-cyborg (0406ec7).
// Отличие от источника одно: запись файла асинхронна, поэтому изменения идут очередью (`locked`), а «побеждает последнее действие» держит номер действия по имени.
import { byteLength, isValidName, MAX_VARS, readDef, readDefs, type Candidate, type EnvVarDef, type EnvView, type NameCheck, type VarStatus } from './env-vars.ts';
import type { EvalResult } from './env-eval.ts';
import { OWN_NAMES_LOCAL, OWN_NAMES_REMOTE, ownNotes, reservedName } from './names.ts';
import type { EnvStorage } from './storage.ts';

export interface Overlay {
  set: ReadonlyMap<string, string>;
  unset: ReadonlySet<string>;
}

/** Отметка окружения сессии при запуске: свёртки значений управляемых имён, сами значения не хранятся. */
export interface EnvStamp {
  digests: Record<string, string>;
  remote: boolean;
}

export type SelectOutcome = { ok: true } | { ok: false; reason: string };

export interface EvalRequest {
  /** Управляемое поверх унаследованного. */
  overlay: Overlay;
  path: string;
  signal: AbortSignal;
}

export interface ManagedEnvDeps {
  storage: EnvStorage;
  evaluate(command: string, request: EvalRequest): Promise<EvalResult>;
  loginPath(): Promise<string>;
  /** Унаследованное окружение приложения. */
  inherited(): Readonly<Record<string, string | undefined>>;
  /** Имена всего унаследованного окружения, без значений. */
  names?(): Promise<readonly string[]> | readonly string[];
  reserved?: NameCheck;
  onChange?(): void;
  /** Слой переменных изменился. */
  onOverlay?(overlay: Overlay): void;
  now?(): Date;
}

/** Предел ядра на значения слоя вместе (`ctx.os.envLayer.set`). */
export const MAX_LAYER_BYTES = 256 * 1024;

/** Унаследованное, поверх него управляемое; `process.env` не меняется никогда. */
export function composeEnv(base: Readonly<Record<string, string | undefined>>, overlay: Overlay): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) if (value !== undefined) env[name] = value;
  for (const name of overlay.unset) delete env[name];
  for (const [name, value] of overlay.set) env[name] = value;
  return env;
}

const digestOf = async (value: string | undefined): Promise<string> => {
  if (value === undefined) return 'none';
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
};

const REASON_TEXT: Record<string, string> = {
  exit: 'команда завершилась с ошибкой',
  empty: 'команда ничего не напечатала',
  nul: 'вывод содержит NUL',
  overflow: 'вывод длиннее 64 КиБ',
  timeout: 'команда не уложилась в 60 с',
  cancelled: 'отменено',
  spawn: 'команда не запустилась',
};
const CANCELLED_TEXT = 'отменено';

/** Управляющие символы (кроме перевода строки и табуляции) из вывода команды вычищаются (clean-text.ts ai-cyborg). */
const cleanMessage = (text: string): string => text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').trim();

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const newId = (): string => [...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, '0')).join('');

export class ManagedEnv {
  private defs: EnvVarDef[] = [];
  private readonly values = new Map<string, string>();
  private readonly status = new Map<string, VarStatus>();
  /** Вывод ошибки неудачного вычисления: в нём бывает само значение, поэтому окно получает его только по запросу. */
  private readonly failures = new Map<string, string>();
  private problems: string[] = [];
  private starting = false;
  private disposed = false;
  /** Имена, которым стартовое вычисление ещё должно значение: любое действие человека над именем снимает его отсюда (побеждает последнее действие). */
  private readonly queue = new Set<string>();
  private cached: Overlay = { set: new Map(), unset: new Set() };
  /** Имена, чьё значение не влезло в предел слоя ядра. */
  private readonly skipped = new Set<string>();
  private readyPromise: Promise<void> = Promise.resolve();
  private pathPromise: Promise<string> | null = null;
  private readonly running = new Map<string, AbortController>();
  private chain: Promise<unknown> = Promise.resolve();
  private readonly reserved: NameCheck;
  private readonly deps: ManagedEnvDeps;

  private constructor(deps: ManagedEnvDeps) {
    this.deps = deps;
    this.reserved = deps.reserved ?? reservedName;
  }

  /** Читает файл; выбранные литералы действуют сразу, выражения вычисляет `start`. */
  static async open(deps: ManagedEnvDeps): Promise<ManagedEnv> {
    const env = new ManagedEnv(deps);
    await env.load();
    for (const def of env.defs) {
      const cand = env.chosen(def);
      if (cand?.kind === 'literal') env.values.set(def.name, cand.value);
    }
    env.rebuild();
    deps.onOverlay?.(env.cached);
    return env;
  }

  private async load(): Promise<void> {
    const read = await this.deps.storage.read();
    if (read.kind === 'absent') return;
    if (read.kind === 'error') {
      this.problems.push(`файл окружения не прочитан: ${read.message}`);
      return;
    }
    let parsed: unknown;
    try {
      if (read.kind === 'oversize') throw new SyntaxError('файл больше 8 МиБ');
      parsed = JSON.parse(read.text);
    } catch (error) {
      let copy = '';
      try {
        copy = await this.deps.storage.keepCorrupt(this.deps.now?.() ?? new Date());
      } catch {
        // Копию не сделать: файл остаётся на месте и не перезаписывается до сохранения человеком.
      }
      this.problems.push(`файл окружения повреждён (${messageOf(error)})${copy ? `, копия: ${copy}` : ''}`);
      return;
    }
    const defs = readDefs(parsed, this.reserved);
    this.defs = defs.vars;
    this.problems.push(...defs.problems);
  }

  private locked<T>(work: () => Promise<T>): Promise<T> {
    const result = this.chain.then(work);
    this.chain = result.catch(() => undefined);
    return result;
  }

  private chosen(def: EnvVarDef): Candidate | undefined {
    const choice = def.choice;
    return choice.kind === 'selected' ? def.candidates.find((c) => c.id === choice.candidate) : undefined;
  }

  private rebuild(): void {
    const set = new Map<string, string>();
    const unset = new Set<string>();
    this.skipped.clear();
    let bytes = 0;
    for (const def of this.defs) {
      const value = this.values.get(def.name);
      if (def.choice.kind === 'unset') unset.add(def.name);
      else if (def.choice.kind === 'selected' && value !== undefined) {
        const size = byteLength(value);
        if (bytes + size > MAX_LAYER_BYTES) this.skipped.add(def.name);
        else {
          bytes += size;
          set.set(def.name, value);
        }
      }
    }
    this.cached = { set, unset };
  }

  private changed(): void {
    this.rebuild();
    this.deps.onOverlay?.(this.cached);
    this.deps.onChange?.();
  }

  private async commit(next: EnvVarDef[]): Promise<void> {
    await this.deps.storage.write(JSON.stringify({ version: 1, vars: next }, null, 2));
    this.defs = next;
    this.problems = this.problems.filter((p) => !p.startsWith('файл окружения повреждён'));
  }

  private def(name: unknown): EnvVarDef {
    const def = typeof name === 'string' ? this.defs.find((d) => d.name === name) : undefined;
    if (!def) throw new Error('Переменной нет в списке');
    return def;
  }

  private replace(name: string, change: (def: EnvVarDef) => EnvVarDef | null): Promise<void> {
    return this.commit(
      this.defs.flatMap((d) => {
        if (d.name !== name) return [d];
        const next = change(d);
        return next ? [next] : [];
      }),
    );
  }

  private clearStatus(name: string): void {
    this.status.delete(name);
    this.failures.delete(name);
  }

  /** Идущее вычисление имени отменяется, его результат состояния не трогает. */
  private abort(name: string): void {
    this.queue.delete(name);
    this.running.get(name)?.abort();
    this.running.delete(name);
    this.clearStatus(name);
  }

  overlay(): Overlay {
    return this.cached;
  }

  /** Конец стартового вычисления. */
  ready(): Promise<void> {
    return this.readyPromise;
  }

  view(): EnvView {
    return {
      vars: this.defs.map((d) => ({
        name: d.name,
        candidates: d.candidates,
        choice: d.choice,
        status: this.status.get(d.name) ?? { kind: 'idle' },
        unapplied: d.choice.kind === 'selected' && (!this.values.has(d.name) || this.skipped.has(d.name)),
        notes: this.skipped.has(d.name) ? [...ownNotes(d.name), 'значение не передано: все значения вместе длиннее 256 КиБ'] : ownNotes(d.name),
      })),
      problems: this.problems,
      starting: this.starting,
    };
  }

  /** Имена унаследованного окружения для подсказки в окне: без значений, служебных и уже заведённых. */
  async inheritedNames(): Promise<string[]> {
    const defined = new Set(this.defs.map((d) => d.name));
    const names = await (this.deps.names?.() ?? Object.keys(this.deps.inherited()));
    return [...names].filter((name) => isValidName(name) && !defined.has(name) && !this.reserved(name)).sort();
  }

  /** Значение, которое получают процессы, - из памяти, без нового вычисления; null - переменная не задана. */
  reveal(name: unknown): string | null {
    return this.effective(this.def(name).name) ?? null;
  }

  /** Вывод ошибки последнего неудачного вычисления; null - его нет. */
  failureOutput(name: unknown): string | null {
    return this.failures.get(this.def(name).name) ?? null;
  }

  private effective(name: string): string | undefined {
    if (this.cached.unset.has(name)) return undefined;
    return this.cached.set.get(name) ?? this.deps.inherited()[name];
  }

  async stamp(remote: boolean): Promise<EnvStamp> {
    const own = remote ? OWN_NAMES_REMOTE : OWN_NAMES_LOCAL;
    const entries = await Promise.all(this.defs.filter((d) => !own(d.name)).map(async (d) => [d.name, await digestOf(this.effective(d.name))] as const));
    return { remote, digests: Object.fromEntries(entries) };
  }

  /** Имена, значение которых для процесса стало другим, чем при запуске сессии с этой отметкой. */
  async stale(stamp: EnvStamp): Promise<string[]> {
    const own = stamp.remote ? OWN_NAMES_REMOTE : OWN_NAMES_LOCAL;
    const names = [...new Set([...Object.keys(stamp.digests), ...this.defs.map((d) => d.name)])].filter((name) => !own(name));
    const changed = await Promise.all(names.map(async (name) => (await digestOf(this.effective(name))) !== (stamp.digests[name] ?? (await digestOf(this.deps.inherited()[name])))));
    return names.filter((_, i) => changed[i]);
  }

  private path(): Promise<string> {
    this.pathPromise ??= this.deps.loginPath();
    return this.pathPromise;
  }

  /** `null` - вычисление отменено другим действием: его результат не нужен. */
  private async run(name: string, command: string): Promise<EvalResult | null> {
    this.running.get(name)?.abort();
    const controller = new AbortController();
    this.running.set(name, controller);
    try {
      const path = await this.path();
      const result = await this.deps.evaluate(command, { overlay: this.cached, path, signal: controller.signal });
      return controller.signal.aborted ? null : result;
    } catch (error) {
      return controller.signal.aborted ? null : { ok: false, reason: 'spawn', stderr: messageOf(error) };
    } finally {
      if (this.running.get(name) === controller) this.running.delete(name);
    }
  }

  private fail(name: string, result: Extract<EvalResult, { ok: false }>): void {
    const output = cleanMessage(result.stderr);
    if (output) this.failures.set(name, output);
    else this.failures.delete(name);
    this.status.set(name, { kind: 'failed', reason: REASON_TEXT[result.reason] ?? result.reason, output: !!output });
    this.changed();
  }

  /** Выбор кандидата: выражение вычисляется сейчас и при каждом повторном выборе; неудача оставляет прежнее состояние. */
  async select(name: unknown, id: unknown): Promise<SelectOutcome> {
    const def = this.def(name);
    const cand = def.candidates.find((c) => c.id === id);
    if (!cand) throw new Error('Кандидата нет в списке');
    this.abort(def.name);
    const choose = (): Promise<void> => this.replace(def.name, (d) => ({ ...d, choice: { kind: 'selected', candidate: cand.id } }));
    if (cand.kind === 'literal') {
      await this.locked(async () => {
        await choose();
        this.values.set(def.name, cand.value);
        this.changed();
      });
      return { ok: true };
    }
    this.status.set(def.name, { kind: 'evaluating', candidate: cand.id });
    this.deps.onChange?.();
    const result = await this.run(def.name, cand.command);
    if (!result) return { ok: false, reason: 'cancelled' };
    if (!result.ok) {
      this.fail(def.name, result);
      return { ok: false, reason: result.reason };
    }
    await this.locked(async () => {
      try {
        await choose();
      } catch (error) {
        this.clearStatus(def.name);
        this.deps.onChange?.();
        throw error;
      }
      this.values.set(def.name, result.value);
      // Пока шла запись, человек мог выбрать другое выражение: его статус не трогается.
      if (!this.running.has(def.name)) this.clearStatus(def.name);
      this.changed();
    });
    return { ok: true };
  }

  /** Снять переменную: у процессов её нет, даже если Cyborg унаследовал её; имя без кандидатов тоже годится. */
  async unset(name: unknown): Promise<void> {
    if (!isValidName(name)) throw new Error('Некорректное имя переменной');
    const refusal = this.reserved(name);
    if (refusal) throw new Error(`${name}: ${refusal}`);
    this.abort(name);
    await this.locked(async () => {
      if (this.defs.some((d) => d.name === name)) await this.replace(name, (d) => ({ ...d, choice: { kind: 'unset' } }));
      else {
        if (this.defs.length >= MAX_VARS) throw new Error(`Переменных больше ${MAX_VARS}`);
        await this.commit([...this.defs, { name, candidates: [], choice: { kind: 'unset' } }]);
      }
      this.values.delete(name);
      this.changed();
    });
  }

  /** «Не трогать»: процессы получают унаследованное значение; кандидаты остаются. */
  async untouch(name: unknown): Promise<void> {
    const def = this.def(name);
    this.abort(def.name);
    await this.locked(async () => {
      await this.replace(def.name, (d) => ({ ...d, choice: { kind: 'untouched' } }));
      this.values.delete(def.name);
      this.changed();
    });
  }

  async remove(name: unknown): Promise<void> {
    const def = this.def(name);
    this.abort(def.name);
    await this.locked(async () => {
      await this.replace(def.name, () => null);
      this.values.delete(def.name);
      this.changed();
    });
  }

  /** Кнопка «Отменить»: идущее вычисление снимается, состояние остаётся прежним. */
  cancel(name: unknown): void {
    const def = this.def(name);
    if (this.status.get(def.name)?.kind !== 'evaluating') return;
    this.abort(def.name);
    this.status.set(def.name, { kind: 'failed', reason: CANCELLED_TEXT, output: false });
    this.deps.onChange?.();
  }

  /** Определения из окна: выбор меняют только действия; правка выбранного выражения возвращает «не трогать», правка выбранного литерала действует сразу. */
  save(raw: unknown): Promise<void> {
    return this.locked(async () => {
      if (!Array.isArray(raw)) throw new Error('Некорректный список переменных');
      const next: EnvVarDef[] = [];
      for (const item of raw) {
        const entry = (typeof item === 'object' && item !== null ? item : {}) as { name?: unknown; candidates?: unknown };
        const taken = new Set<string>();
        const candidates = (Array.isArray(entry.candidates) ? entry.candidates : []).map((c: unknown) => {
          const cand = (typeof c === 'object' && c !== null ? { ...c } : {}) as Record<string, unknown>;
          let id = typeof cand.id === 'string' && !taken.has(cand.id) ? cand.id : newId();
          while (taken.has(id)) id = newId();
          taken.add(id);
          return { ...cand, id };
        });
        const def = readDef({ name: entry.name, candidates }, this.reserved);
        if (typeof def === 'string') throw new Error(def);
        if (next.some((d) => d.name === def.name)) throw new Error(`${def.name}: имя повторено`);
        const prev = this.defs.find((d) => d.name === def.name);
        next.push({ ...def, choice: prev?.choice ?? { kind: 'untouched' } });
      }
      if (next.length > MAX_VARS) throw new Error(`Переменных больше ${MAX_VARS}`);
      const touched: string[] = [];
      for (const def of next) {
        const prev = this.defs.find((d) => d.name === def.name);
        if (prev && JSON.stringify(prev.candidates) !== JSON.stringify(def.candidates)) touched.push(def.name);
      }
      for (const prev of this.defs) if (!next.some((d) => d.name === prev.name)) touched.push(prev.name);
      // Выбранное выражение с прежним текстом остаётся выбранным и без значения: его вычисляет старт либо вычисление не удалось, и до следующего старта выбор не теряется.
      const keeps = new Set<string>();
      const literals = new Map<string, string>();
      const final = next.map((def): EnvVarDef => {
        const choice = def.choice;
        if (choice.kind !== 'selected') return def;
        const cand = def.candidates.find((c) => c.id === choice.candidate);
        if (!cand) return { ...def, choice: { kind: 'untouched' } };
        if (cand.kind === 'literal') {
          literals.set(def.name, cand.value);
          return def;
        }
        const same = this.defs.find((d) => d.name === def.name)?.candidates.find((c) => c.id === choice.candidate);
        if (same?.kind !== 'expr' || same.command !== cand.command) return { ...def, choice: { kind: 'untouched' } };
        keeps.add(def.name);
        return def;
      });
      for (const name of touched) {
        // Идущее вычисление выбранного выражения с прежним текстом - стартовое: его правка другого кандидата не касается. Чужое (выбор человека другого кандидата) отменяется.
        const foreign = this.status.get(name)?.kind === 'evaluating' && !this.queue.has(name);
        if (!keeps.has(name) || foreign) this.abort(name);
      }
      await this.commit(final);
      // Значения берутся после записи: стартовое вычисление могло закончиться, пока она шла.
      for (const name of [...this.values.keys()]) if (!keeps.has(name)) this.values.delete(name);
      for (const [name, value] of literals) this.values.set(name, value);
      this.changed();
    });
  }

  /** Старт Cyborg: выражения выбранных переменных вычисляются заново, по очереди (по одному pinentry). */
  start(): Promise<void> {
    const pending = this.defs.filter((d) => this.chosen(d)?.kind === 'expr').map((d) => d.name);
    if (!pending.length) return this.readyPromise;
    this.starting = true;
    for (const name of pending) {
      this.queue.add(name);
      const def = this.defs.find((d) => d.name === name);
      this.status.set(name, { kind: 'evaluating', ...candidateOf(def && this.chosen(def)) });
    }
    this.deps.onChange?.();
    this.readyPromise = (async () => {
      try {
        for (const name of pending) {
          // Очередь снимает действие человека над именем: его выбор уже вычисляется или состоялся, старый кандидат ему не помеха.
          if (this.disposed) break;
          if (!this.queue.has(name)) continue;
          const def = this.defs.find((d) => d.name === name);
          const cand = def && this.chosen(def);
          if (cand?.kind !== 'expr') {
            this.queue.delete(name);
            continue;
          }
          const result = await this.run(name, cand.command);
          if (!result) continue;
          this.queue.delete(name);
          if (!result.ok) this.fail(name, result);
          else {
            this.values.set(name, result.value);
            this.clearStatus(name);
            this.changed();
          }
        }
      } finally {
        this.queue.clear();
        this.starting = false;
        this.deps.onChange?.();
      }
    })();
    return this.readyPromise;
  }

  /** Определения перечитаны с диска: изменившийся выбор применяется - литерал сразу, выражение вычисляется заново; свои записи ничего не меняют. */
  reload(): Promise<void> {
    return this.locked(async () => {
      if (this.disposed) return;
      const read = await this.deps.storage.read();
      if (read.kind !== 'text') return;
      let next: EnvVarDef[];
      try {
        next = readDefs(JSON.parse(read.text), this.reserved).vars;
      } catch {
        // Файл испорчен: прежнее состояние остаётся, повреждение покажет следующий запуск.
        return;
      }
      const prev = readDefs({ vars: this.defs }, this.reserved).vars;
      if (JSON.stringify(next) === JSON.stringify(prev)) return;
      this.defs = next;
      const pending: [string, string][] = [];
      for (const def of next) {
        const old = prev.find((d) => d.name === def.name);
        const cand = this.chosen(def);
        const was = old && this.chosen(old);
        if (JSON.stringify(old?.choice) === JSON.stringify(def.choice) && JSON.stringify(was) === JSON.stringify(cand)) continue;
        this.abort(def.name);
        this.values.delete(def.name);
        if (cand?.kind === 'literal') this.values.set(def.name, cand.value);
        else if (cand?.kind === 'expr') pending.push([def.name, cand.command]);
      }
      for (const old of prev) {
        if (next.some((d) => d.name === old.name)) continue;
        this.abort(old.name);
        this.values.delete(old.name);
      }
      this.changed();
      for (const [name, command] of pending) void this.evaluateChosen(name, command);
    });
  }

  private async evaluateChosen(name: string, command: string): Promise<void> {
    const def = this.defs.find((d) => d.name === name);
    this.status.set(name, { kind: 'evaluating', ...candidateOf(def && this.chosen(def)) });
    this.deps.onChange?.();
    const result = await this.run(name, command);
    if (!result) return;
    if (!result.ok) return this.fail(name, result);
    this.values.set(name, result.value);
    this.clearStatus(name);
    this.changed();
  }

  /** Cyborg закрывается: идущие вычисления снимаются. */
  dispose(): void {
    this.disposed = true;
    for (const controller of this.running.values()) controller.abort();
    this.running.clear();
  }
}

const candidateOf = (cand: Candidate | undefined): { candidate?: string } => (cand ? { candidate: cand.id } : {});
