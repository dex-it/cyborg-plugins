// PIN нигде не хранится: в хранилище секретов лежат соль и производная PBKDF2-SHA256 (Web Crypto; `node:crypto` и scrypt плагину недоступны),
// там же счётчик неверных попыток, чтобы перезапуск приложения паузу не снимал.

export const ITERATIONS = 600_000;
/** Столько неверных попыток идут без паузы; дальше пауза удваивается. */
export const FREE_ATTEMPTS = 3;
export const FIRST_DELAY_SECONDS = 5;
export const MAX_DELAY_SECONDS = 300;

const PIN = /^[^\p{C}\s]{4,64}$/u;

export interface PinRecord {
  readonly v: 1;
  readonly salt: string;
  readonly hash: string;
  readonly iterations: number;
  readonly failures: number;
  /** Время, мс от эпохи, до которого попытки не принимаются. */
  readonly blockedUntil: number;
}

export const validPin = (pin: unknown): pin is string => typeof pin === 'string' && PIN.test(pin);

export const delaySeconds = (failures: number): number => (failures < FREE_ATTEMPTS ? 0 : Math.min(FIRST_DELAY_SECONDS * 2 ** (failures - FREE_ATTEMPTS), MAX_DELAY_SECONDS));

const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

async function derive(pin: string, salt: string, iterations: number): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(pin.normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: encoder.encode(salt), iterations }, key, 256);
  return hex(new Uint8Array(bits));
}

export async function createRecord(pin: string): Promise<PinRecord> {
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
  return { v: 1, salt, hash: await derive(pin, salt, ITERATIONS), iterations: ITERATIONS, failures: 0, blockedUntil: 0 };
}

export const matches = async (record: PinRecord, pin: string): Promise<boolean> => (await derive(pin, record.salt, record.iterations)) === record.hash;

/** Запись из хранилища; чужая или битая форма - undefined. */
export function parseRecord(text: string): PinRecord | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  if (r.v !== 1 || typeof r.salt !== 'string' || typeof r.hash !== 'string' || !count(r.iterations) || r.iterations === 0 || !count(r.failures) || !count(r.blockedUntil)) return undefined;
  return { v: 1, salt: r.salt, hash: r.hash, iterations: r.iterations, failures: r.failures, blockedUntil: r.blockedUntil };
}
