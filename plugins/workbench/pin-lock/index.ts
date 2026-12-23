import type { Disposable, PluginContext, PluginModule, UiLock } from '@cyborg-harness/contracts';
import { createRecord, delaySeconds, matches, parseRecord, validPin, type PinRecord } from './pin.ts';

// Замок окна по PIN. Механизм (скрыть чужие виды, погасить чужие сочетания) даёт ядро по праву ui.lock; плагин решает, когда закрывать окно и чем открывать.
// Манифест объявляет lock.onStart: окно закрыто до активации, поэтому первое дело плагина - либо удержать замок (PIN задан), либо снять его.

const KEY = 'pin';

export type Outcome = { readonly ok: true } | { readonly ok: false; readonly reason: 'format' | 'wrong' | 'blocked' | 'no-pin'; readonly retryInSeconds?: number };

export interface Status {
  readonly pinSet: boolean;
  readonly locked: boolean;
  /** Сколько секунд попытки ещё не принимаются; 0 - принимаются. */
  readonly retryInSeconds: number;
}

const plugin: PluginModule = {
  config: { defaults: { idleSeconds: 600, onScreenLock: true, onResume: true } },
  async activate(ctx: PluginContext) {
    const ui = ctx.os.ui;
    if (!ui) throw new Error('нет ctx.os.ui: в манифесте pin-lock нет права ui.lock');
    let held: UiLock | undefined;

    // Операции с записью и замком идут по одной: параллельные попытки не должны обходить счётчик.
    let tail: Promise<unknown> = Promise.resolve();
    const serial = <T>(job: () => Promise<T>): Promise<T> => {
      const next = tail.then(job, job);
      tail = next.catch(() => undefined);
      return next;
    };

    const read = async (): Promise<PinRecord | undefined> => {
      let text: string | undefined;
      try {
        text = await ctx.os.secrets.get(KEY);
      } catch (error) {
        if ((error as { code?: unknown }).code !== 'Unavailable') throw error;
        // Без шифрования ОС PIN задать было нельзя и проверить нечем: окно, запертое навсегда, хуже открытого.
        ctx.log('хранилище секретов ОС недоступно: замок не работает', 'warn');
        return undefined;
      }
      if (text === undefined) return undefined;
      const record = parseRecord(text);
      if (!record) ctx.log('запись PIN повреждена: замок не работает, задайте PIN заново', 'warn');
      return record;
    };
    const write = (record: PinRecord): Promise<void> => ctx.os.secrets.set(KEY, JSON.stringify(record));
    const wait = (record: PinRecord): number => Math.max(0, Math.ceil((record.blockedUntil - Date.now()) / 1000));

    const close = async (): Promise<void> => {
      held = await ui.lock({ hideNotifications: true });
    };
    const open = async (): Promise<void> => {
      // Замок lock.onStart плагин не брал: чтобы снять его, берётся тот же и отпускается.
      held ??= await ui.lock();
      await held.release();
      held = undefined;
    };

    /** Сверка PIN со счётчиком попыток: общая для открытия окна, смены и снятия PIN. */
    const check = async (record: PinRecord, pin: unknown): Promise<Outcome> => {
      if (wait(record) > 0) return { ok: false, reason: 'blocked', retryInSeconds: wait(record) };
      if (typeof pin === 'string' && (await matches(record, pin))) {
        if (record.failures > 0) await write({ ...record, failures: 0, blockedUntil: 0 });
        return { ok: true };
      }
      const failures = record.failures + 1;
      const delay = delaySeconds(failures);
      await write({ ...record, failures, blockedUntil: delay > 0 ? Date.now() + delay * 1000 : 0 });
      ctx.log(`неверный PIN, попытка ${String(failures)}`, 'warn');
      return { ok: false, reason: 'wrong', ...(delay > 0 && { retryInSeconds: delay }) };
    };

    const lockNow = (): Promise<Outcome> =>
      serial(async () => {
        if (!(await read())) return { ok: false, reason: 'no-pin' };
        await close();
        return { ok: true };
      });

    ctx.commands.register('pin-lock.lock', async () => {
      const outcome = await lockNow();
      if (!outcome.ok) {
        // Сочетание без заданного PIN не должно молчать; ответа на вопрос команда не ждёт.
        void ctx.dialogs
          .show({ kind: 'ask', title: 'PIN не задан', message: 'Окно закрывать нечем. Задайте PIN в области «Замок окна».', buttons: [{ id: 'set', label: 'Задать' }, { id: 'later', label: 'Позже' }] })
          .then((choice) => (choice === 'set' ? ctx.views.reveal('main') : undefined))
          .catch((error: unknown) => ctx.log(`вопрос о PIN: ${error instanceof Error ? error.message : String(error)}`, 'warn'));
      }
      return outcome;
    });
    ctx.commands.register('pin-lock.unlock', (pin) =>
      serial(async (): Promise<Outcome> => {
        const record = await read();
        const outcome: Outcome = record ? await check(record, pin) : { ok: true };
        if (outcome.ok) await open();
        return outcome;
      }),
    );
    ctx.commands.register('pin-lock.status', () =>
      serial(async (): Promise<Status> => {
        const record = await read();
        return { pinSet: record !== undefined, locked: held !== undefined, retryInSeconds: record ? wait(record) : 0 };
      }),
    );
    ctx.commands.register('pin-lock.set-pin', (next, current) =>
      serial(async (): Promise<Outcome> => {
        if (!validPin(next)) return { ok: false, reason: 'format' };
        const record = await read();
        if (record) {
          const outcome = await check(record, current);
          if (!outcome.ok) return outcome;
        }
        await write(await createRecord(next));
        return { ok: true };
      }),
    );
    ctx.commands.register('pin-lock.clear-pin', (current) =>
      serial(async (): Promise<Outcome> => {
        const record = await read();
        if (!record) return { ok: false, reason: 'no-pin' };
        const outcome = await check(record, current);
        if (!outcome.ok) return outcome;
        await ctx.os.secrets.delete(KEY);
        if (held) await open();
        return outcome;
      }),
    );

    const auto = (): void => void lockNow().catch((error: unknown) => ctx.log(`окно не закрыто: ${error instanceof Error ? error.message : String(error)}`, 'error'));
    const flag = (name: 'onScreenLock' | 'onResume'): boolean => ctx.config?.get()[name] !== false;
    ctx.system.onScreenLock(() => (flag('onScreenLock') ? auto() : undefined));
    ctx.system.onResume(() => (flag('onResume') ? auto() : undefined));
    let idle: Disposable | undefined;
    let idleSeconds = 0;
    const watchIdle = (): void => {
      const value = ctx.config?.get().idleSeconds;
      const seconds = typeof value === 'number' ? value : 0;
      if (seconds === idleSeconds) return;
      idle?.dispose();
      idleSeconds = seconds;
      idle = seconds > 0 ? ctx.system.onIdle(seconds, auto) : undefined;
    };
    watchIdle();
    ctx.config?.onChange(watchIdle);

    await serial(async () => {
      if (await read()) await close();
      else await open();
    });
    return undefined;
  },
};

export default plugin;
