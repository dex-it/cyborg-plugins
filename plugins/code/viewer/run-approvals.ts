// Хранилище одобрений запуска (`run-approvals.json`, `src/main/run-approvals.ts` ai-cyborg): realpath файла -> что человек одобрил. Один файл в каталоге данных плагина.
// Одобрение привязано к содержимому (SHA-256) и к команде, которой оно запускается: снятый бит исполнения меняет команду, а не хэш.

const LIMIT = 1000;
const SHA256 = /^[0-9a-f]{64}$/;

export interface Approval {
  readonly sha256: string;
  readonly command: readonly string[];
}

/** Файл одобрений для хранилища: чтение и атомарная запись текста (`ctx.os.fs`). */
export interface ApprovalFile {
  /** Текст файла; нет файла - `undefined`. */
  read(): Promise<string | undefined>;
  write(text: string): Promise<void>;
}

const isApproval = (value: unknown): value is Approval => {
  if (typeof value !== 'object' || value === null) return false;
  const { sha256, command } = value as Record<string, unknown>;
  return typeof sha256 === 'string' && SHA256.test(sha256) && Array.isArray(command) && command.length > 0 && command.every((word) => typeof word === 'string');
};

export class RunApprovals {
  private readonly file: ApprovalFile;
  private readonly log: (message: string) => void;

  constructor(file: ApprovalFile, log: (message: string) => void = () => undefined) {
    this.file = file;
    this.log = log;
  }

  /** Записи, прошедшие проверку: битый файл, не объект и плохие записи дают пусто. */
  private async read(): Promise<Record<string, Approval>> {
    try {
      const text = await this.file.read();
      if (text === undefined) return {};
      const data: unknown = JSON.parse(text);
      if (typeof data !== 'object' || data === null || Array.isArray(data)) return {};
      return Object.fromEntries(Object.entries(data).filter((e): e is [string, Approval] => e[0].startsWith('/') && isApproval(e[1])));
    } catch {
      return {};
    }
  }

  async get(real: string): Promise<Approval | undefined> {
    return (await this.read())[real];
  }

  /** Сбой записи не бросает: запуск идёт, в следующий раз спросят снова. */
  async set(real: string, approval: Approval): Promise<boolean> {
    const all = await this.read();
    delete all[real];
    all[real] = { sha256: approval.sha256, command: [...approval.command] };
    try {
      await this.file.write(JSON.stringify(Object.fromEntries(Object.entries(all).slice(-LIMIT)), null, 2));
      return true;
    } catch (error) {
      this.log(`Одобрения запуска: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }
}
