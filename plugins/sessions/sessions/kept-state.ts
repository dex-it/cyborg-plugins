import type { PluginContext } from '@cyborg-harness/contracts';

// Раздел `state` плагина: то, что должно пережить перезапуск его хоста (выданные номера, показанные отметки окружения). Выход из приложения его стирает:
// сессии кончаются вместе с приложением. Значения переменных и их свёртки сюда не пишутся - только имена.

export interface Kept {
  /** Наибольший выданный номер сессии (`numbers.ts`). */
  readonly last?: number;
  /** Имена изменившихся переменных по id сессии: отметки, уже показанные на вкладках (`env-restart.ts`). */
  readonly stale?: Readonly<Record<string, readonly string[]>>;
}

export interface KeptState {
  get(): Kept;
  /** Дописывает поля; записи идут по очереди, чтобы одна не затёрла другую. */
  set(patch: Kept): Promise<unknown>;
}

export function keptState(ctx: PluginContext): KeptState {
  const section = ctx.state;
  let data: Kept = { ...(section?.get() as Kept | undefined) };
  let write: Promise<unknown> = Promise.resolve();
  const save = (next: Kept): Promise<unknown> => {
    data = next;
    write = write.then(() => section?.set('workspace', { ...next })).catch((error: unknown) => ctx.log(`состояние сессий не записано: ${String(error)}`, 'warn'));
    return write;
  };
  ctx.subscriptions.add(ctx.system.onBeforeQuit(async () => void (await save({}))));
  return { get: () => data, set: (patch) => save({ ...data, ...patch }) };
}
