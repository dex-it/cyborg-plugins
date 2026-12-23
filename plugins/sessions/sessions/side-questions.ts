// Вопросы к модам cyborg-ask: мод забирает их долгим опросом, задаёт форку своей сессии и присылает ответ. Перенос src/main/side-questions.ts ai-cyborg
// на сервер ядра (`ctx.os.serve.http`). Отличие: обработчик ядра не видит обрыва соединения, поэтому получение подтверждается самим протоколом - мод опрашивает
// снова только после того, как отправил ответ, и новый опрос при неотвеченном вопросе значит, что вопрос до него не дошёл: он отдаётся ещё раз, но не больше одного.

import type { SideAnswer } from './side-question.ts';

export interface SideAsk {
  id: string;
  prompt: string;
}

/** Мод держит запрос открытым столько, пока ждёт вопроса; потом спрашивает снова. Ядро обрывает запрос через 30 с. */
export const SIDE_HOLD_MS = 15_000;
/** Мод считается живым, пока его запрос открыт или с последнего прошло меньше этого. */
export const SIDE_ALIVE_MS = 40_000;
/** На остывшем кэше форк записывает весь контекст заново: это долго. */
export const SIDE_ANSWER_MS = 180_000;
const MAX_REDELIVERIES = 1;

/** Номер вопроса от вида: вид знает его заранее, чтобы снять вопрос. */
export const isSideId = (id: unknown): id is string => typeof id === 'string' && /^[\w-]{1,64}$/.test(id);

interface Pending {
  caller: string;
  ask: SideAsk;
  /** Вопрос отдан опросу и ждёт ответа. */
  delivered: boolean;
  redelivered: number;
  resolve: (answer: SideAnswer) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class SideQuestions {
  private readonly queues = new Map<string, SideAsk[]>();
  private readonly waiters = new Map<string, (ask: SideAsk | null) => void>();
  private readonly pending = new Map<string, Pending>();
  private readonly seen = new Map<string, number>();
  private readonly now: () => number;
  private readonly holdMs: number;
  private readonly answerMs: number;

  constructor(now: () => number = Date.now, holdMs = SIDE_HOLD_MS, answerMs = SIDE_ANSWER_MS) {
    this.now = now;
    this.holdMs = holdMs;
    this.answerMs = answerMs;
  }

  /** Мод сессии на связи: ждёт вопроса, спрашивал недавно или занят форком. */
  ready(caller: string): boolean {
    const at = this.seen.get(caller);
    if (this.waiters.has(caller) || (at !== undefined && this.now() - at < SIDE_ALIVE_MS)) return true;
    for (const p of this.pending.values()) if (p.caller === caller && p.delivered) return true;
    return false;
  }

  ask(caller: string, prompt: string, id: string = crypto.randomUUID()): Promise<SideAnswer> {
    if (this.pending.has(id)) return Promise.resolve({ ok: false, reason: 'bad-request' });
    if (!this.ready(caller)) return Promise.resolve({ ok: false, reason: 'no-mod' });
    const ask: SideAsk = { id, prompt };
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.settle(ask.id, { ok: false, reason: 'timeout' }), this.answerMs);
      this.pending.set(ask.id, { caller, ask, delivered: false, redelivered: 0, resolve, timer });
      this.hand(caller, ask);
    });
  }

  /** Вид снял вопрос: из очереди он уходит сразу, форк мод прервёт по ответу alive. */
  cancel(caller: string, id: string): boolean {
    const p = this.pending.get(id);
    if (!p || p.caller !== caller) return false;
    this.settle(id, { ok: false, reason: 'cancelled' });
    return true;
  }

  /** Мод во время форка: нужен ли ещё ответ на вопрос id. */
  alive(caller: string, id: string): boolean {
    this.seen.set(caller, this.now());
    return this.pending.get(id)?.caller === caller;
  }

  /** Долгий опрос мода: вопрос, как только он есть, либо null по истечении ожидания. */
  next(caller: string): Promise<SideAsk | null> {
    this.seen.set(caller, this.now());
    this.recover(caller);
    const queued = this.queues.get(caller)?.shift();
    if (queued) return Promise.resolve(this.deliver(queued));
    this.waiters.get(caller)?.(null);
    return new Promise((resolve) => {
      const done = (ask: SideAsk | null): void => {
        clearTimeout(timer);
        if (this.waiters.get(caller) === done) this.waiters.delete(caller);
        this.seen.set(caller, this.now());
        resolve(ask && this.deliver(ask));
      };
      const timer = setTimeout(() => done(null), this.holdMs);
      this.waiters.set(caller, done);
    });
  }

  /** Ответ мода; чужой или уже закрытый вопрос не принимается. */
  answer(caller: string, id: string, answer: SideAnswer): boolean {
    const p = this.pending.get(id);
    if (!p || p.caller !== caller) return false;
    this.settle(id, answer);
    return true;
  }

  /** Сессия завершилась: её вопросы закрываются, мод забывается. */
  drop(caller: string): void {
    this.waiters.get(caller)?.(null);
    this.queues.delete(caller);
    this.seen.delete(caller);
    for (const [id, p] of this.pending) if (p.caller === caller) this.settle(id, { ok: false, reason: 'session-ended' });
  }

  /** Плагин выключается: ни один таймер не остаётся. */
  dispose(): void {
    for (const caller of new Set([...this.waiters.keys(), ...[...this.pending.values()].map((p) => p.caller)])) this.drop(caller);
  }

  private deliver(ask: SideAsk): SideAsk {
    const p = this.pending.get(ask.id);
    if (p) p.delivered = true;
    return ask;
  }

  /** Новый опрос того же мода: отданный и неотвеченный вопрос потерян по дороге. */
  private recover(caller: string): void {
    for (const [id, p] of this.pending) {
      if (p.caller !== caller || !p.delivered) continue;
      if (p.redelivered >= MAX_REDELIVERIES) this.settle(id, { ok: false, reason: 'lost' });
      else {
        p.redelivered++;
        p.delivered = false;
        this.queues.set(caller, [p.ask, ...(this.queues.get(caller) ?? [])]);
      }
    }
  }

  private hand(caller: string, ask: SideAsk): void {
    const waiter = this.waiters.get(caller);
    if (waiter) waiter(ask);
    else this.queues.set(caller, [...(this.queues.get(caller) ?? []), ask]);
  }

  private settle(id: string, answer: SideAnswer): void {
    const p = this.pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(id);
    const queue = this.queues.get(p.caller);
    if (queue) this.queues.set(p.caller, queue.filter((a) => a.id !== id));
    p.resolve(answer);
  }
}

/** Тело ответа мода в SideAnswer: только известные поля нужных типов. */
export function parseSideAnswer(body: unknown): { id: string; answer: SideAnswer } | null {
  if (typeof body !== 'object' || body === null) return null;
  const b = body as Record<string, unknown>;
  if (typeof b.id !== 'string') return null;
  const usage = typeof b.usage === 'object' && b.usage !== null ? (b.usage as Record<string, unknown>) : undefined;
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const answer: SideAnswer = { ok: b.isAnswered === true && typeof b.text === 'string' };
  if (typeof b.text === 'string') answer.text = b.text;
  if (typeof b.reason === 'string') answer.reason = b.reason;
  if (num(b.status) !== undefined) answer.status = num(b.status);
  if (num(b.ms) !== undefined) answer.ms = num(b.ms);
  if (usage) {
    answer.usage = {
      input_tokens: num(usage.input_tokens),
      output_tokens: num(usage.output_tokens),
      cache_read_input_tokens: num(usage.cache_read_input_tokens),
      cache_creation_input_tokens: num(usage.cache_creation_input_tokens),
    };
  }
  return { id: b.id, answer };
}
