// Выбор человека по зеркалу настройки Claude: включено ли оно и какие серверы MCP и переменные env уходят. По умолчанию выключено и ничего не уходит.
// Хранится в каталоге данных плагина (`ctx.os.paths.data`, у пользователя, права не нужны), а не в `config`: плагин не различает слои config, а слой воркспейса приходит
// из репозитория команды и не должен уметь включить отправку ~/.claude на хост.
import type { OsFs } from '@cyborg-harness/contracts';
import { NO_CONSENT, type MirrorConsent } from './mirror.ts';

const NAME = /^[\w.@:-]{1,128}$/;
const names = (v: unknown): string[] => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string' && NAME.test(x)))].sort() : []);

export class MirrorStore {
  private readonly fs: Pick<OsFs, 'readText' | 'writeText'>;
  private readonly file: string;

  constructor(fs: Pick<OsFs, 'readText' | 'writeText'>, dataDir: string) {
    this.fs = fs;
    this.file = `${dataDir}/mirror.json`;
  }

  async get(): Promise<MirrorConsent> {
    try {
      const v = JSON.parse(await this.fs.readText(this.file)) as Record<string, unknown>;
      return { enabled: v.enabled === true, mcp: names(v.mcp), env: names(v.env) };
    } catch {
      return { ...NO_CONSENT };
    }
  }

  async set(consent: MirrorConsent): Promise<MirrorConsent> {
    const next: MirrorConsent = { enabled: consent.enabled === true, mcp: names(consent.mcp), env: names(consent.env) };
    await this.fs.writeText(this.file, JSON.stringify(next));
    return next;
  }
}
