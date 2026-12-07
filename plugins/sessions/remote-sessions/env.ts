// Управляемое окружение для хостов (`cyborg.env`, плагин managed-env; src/main/remote/remote-sessions.ts ai-cyborg 0406ec7): переменные сессии и токен входа Claude.
// Значения живут только в памяти и уходят демону в `spawn` и `wake` по каналу ssh, не аргументами. Без поставщика переменных нет, токен - унаследованный.
import type { EnvSnapshot, ManagedEnvironment } from '@cyborg-plugins/contracts';
import type { Vars } from './protocol.ts';

export const CLAUDE_TOKEN_ENV = 'CLAUDE_CODE_OAUTH_TOKEN';

/** Стартовое вычисление выражений ждётся не дольше, чем ждёт его ядро для запусков. */
const READY_MS = 5 * 60_000;
const POLL_MS = 200;

export interface HostEnv {
  /** Переменные для процессов сессии на хосте: управляемое без токена входа - он идёт только доступом Claude. */
  vars(): Promise<Vars>;
  /** CLAUDE_CODE_OAUTH_TOKEN локальных процессов: выбранный, иначе унаследованный; снятый - нет. */
  token(): Promise<string | null>;
}

export interface HostEnvDeps {
  contract(): Pick<ManagedEnvironment, 'snapshot'> | undefined;
  inherited(): Promise<string | undefined>;
  sleep?: (ms: number) => Promise<void>;
}

export function hostEnv(deps: HostEnvDeps): HostEnv {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const snapshot = async (): Promise<EnvSnapshot | undefined> => {
    const contract = deps.contract();
    if (!contract) return undefined;
    let now = await contract.snapshot();
    for (let waited = 0; now.starting && waited < READY_MS; waited += POLL_MS) {
      await sleep(POLL_MS);
      now = await contract.snapshot();
    }
    return now;
  };
  return {
    async vars() {
      const now = await snapshot();
      return {
        set: Object.fromEntries(Object.entries(now?.set ?? {}).filter(([name]) => name !== CLAUDE_TOKEN_ENV)),
        unset: (now?.unset ?? []).filter((name) => name !== CLAUDE_TOKEN_ENV),
      };
    },
    async token() {
      const now = await snapshot();
      const chosen = now?.set[CLAUDE_TOKEN_ENV];
      if (chosen !== undefined) return chosen || null;
      if (now?.unset.includes(CLAUDE_TOKEN_ENV)) return null;
      return (await deps.inherited()) || null;
    },
  };
}
