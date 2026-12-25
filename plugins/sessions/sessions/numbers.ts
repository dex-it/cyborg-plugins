import type { PluginContext } from '@cyborg-harness/contracts';

// Номера сессий («Claude Code 3», `CC3`): выданный за время работы приложения заново не выдаётся - по нему адресуются очередь, итог и закрытие (FR-15010).
// Наибольший выданный лежит в разделе `state` плагина и переживает перезапуск его хоста; выход из приложения его сбрасывает, и новый запуск
// считает от номеров оставшихся вкладок.

/** Номер из заголовка вкладки («Claude Code 3» - 3). */
export const numberInTitle = (title: string): number | undefined => {
  const digits = /(\d+)$/.exec(title)?.[1];
  return digits === undefined ? undefined : Number(digits);
};

export class Numbers {
  private last = 0;
  private write: Promise<unknown> = Promise.resolve();

  private readonly store: (last: number | undefined) => Promise<unknown>;

  constructor(saved: unknown = 0, store: (last: number | undefined) => Promise<unknown> = async () => undefined) {
    if (typeof saved === 'number' && Number.isSafeInteger(saved) && saved > 0) this.last = saved;
    this.store = store;
  }

  /** Номер занят вкладкой (заголовок документа, подхваченная сессия): меньшие и он сам заново не выдаются. */
  seen(number: number | undefined): void {
    if (number === undefined || !Number.isSafeInteger(number) || number <= this.last) return;
    this.last = number;
    this.save(number);
  }

  issue(): number {
    this.last += 1;
    this.save(this.last);
    return this.last;
  }

  /** Всё выданное записано: хост может упасть сразу после открытия вкладки. */
  saved(): Promise<unknown> {
    return this.write;
  }

  /** Приложение закрывается: следующий запуск не продолжает этот счёт. */
  reset(): Promise<unknown> {
    this.save(undefined);
    return this.write;
  }

  private save(last: number | undefined): void {
    this.write = this.write.then(() => this.store(last));
  }
}

export function createNumbers(ctx: PluginContext): Numbers {
  const state = ctx.state;
  const numbers = new Numbers(state?.get().last, async (last) => {
    await state?.set('workspace', last === undefined ? {} : { last }).catch((error: unknown) => ctx.log(`номера сессий не записаны: ${String(error)}`, 'warn'));
  });
  ctx.subscriptions.add(ctx.system.onBeforeQuit(async () => void (await numbers.reset())));
  return numbers;
}
