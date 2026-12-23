// Команда проекта перед запуском Claude в локальных сессиях (FR-21018): хранилище, подтверждение места и вопрос. Перенос src/main/prelaunch.ts ai-cyborg
// (fdd0202, fb90694). Отличия на ядре: файл воркспейса плагину неизвестен, зато раздел `state` воркспейса ядро держит по его пути - подтверждения лежат
// там, а не в `prelaunch-approvals.json`, и подтверждённое в одном файле воркспейса в другом не действует.
import type { AskDialog, OsFs } from '@cyborg-harness/contracts';
import { MAX_TEXT_BYTES } from './env-vars.ts';
import type { EnvStorage } from './storage.ts';

export const PRELAUNCH_FILE = 'session-prelaunch.json';
/** Сколько подтверждений хранится; давние вытесняются. */
export const MAX_APPROVALS = 1000;
const REFUSED = 'Запуск отменён: команда перед запуском Claude не подтверждена для этого воркспейса';
const SHOWN_COMMAND = 1000;
const SHOWN_REPOS = 10;
const SHOWN_LINE = 200;
/** Предел пояснения диалога ядра. */
const MAX_DIALOG_TEXT = 4000;

/** Готовая команда direnv: ошибка direnv (например, неразрешённый .envrc) становится ошибкой команды, а `eval "$(…)"` её проглотил бы. */
export const direnvCommand = (shell: string): string => `e=$(direnv export ${shell.slice(shell.lastIndexOf('/') + 1) === 'zsh' ? 'zsh' : 'bash'}) && eval "$e"`;

/** Команды перед запуском Claude по проектам. Лежат в каталоге данных плагина, а не в файле воркспейса: чужой воркспейс не должен приносить исполняемое. */
export class PrelaunchStore {
  readonly #storage: EnvStorage;
  readonly #file: string;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(storage: EnvStorage & { readonly file: string }) {
    this.#storage = storage;
    this.#file = storage.file;
  }

  /** `null` - файл повреждён. Нечитаемый - исключение: ни «команды нет», ни повод его переписать. */
  async #read(): Promise<Record<string, string> | null> {
    const read = await this.#storage.read();
    if (read.kind === 'absent') return {};
    if (read.kind === 'error') throw new Error(`Файл команд перед запуском Claude не прочитан: ${read.message}`);
    let data: unknown = null;
    if (read.kind === 'text') {
      try {
        data = JSON.parse(read.text);
      } catch {
        // повреждён
      }
    }
    if (typeof data !== 'object' || data === null || Array.isArray(data) || Object.values(data).some((v) => typeof v !== 'string')) return null;
    return data as Record<string, string>;
  }

  async of(projectId: string): Promise<string> {
    await this.#queue;
    const all = await this.#read();
    // Молча без команды сессия ушла бы не к тому провайдеру.
    if (!all) throw new Error(`Файл команд перед запуском Claude повреждён: ${this.#file}. Сохраните команду в окне «Окружение» заново`);
    return Object.hasOwn(all, projectId) ? (all[projectId] ?? '') : '';
  }

  /** Пустая команда снимает запись; повреждённый файл перед перезаписью копируется рядом. Ответ - записанная команда. */
  set(projectId: string, command: unknown): Promise<string> {
    if (typeof command !== 'string') return Promise.reject(new Error('Некорректная команда'));
    if (command.includes('\0')) return Promise.reject(new Error('Команда содержит NUL'));
    if (new TextEncoder().encode(command).length > MAX_TEXT_BYTES) return Promise.reject(new Error('Команда длиннее 64 КиБ'));
    const stored = command.trim() ? command : '';
    const write = this.#queue.then(async () => {
      let all = await this.#read();
      if (!all) {
        await this.#storage.keepCorrupt(new Date());
        all = {};
      }
      if (stored) all[projectId] = stored;
      else delete all[projectId];
      await this.#storage.write(JSON.stringify(all, null, 2));
      return stored;
    });
    this.#queue = write.catch(() => undefined);
    return write;
  }
}

/** Где команда выполнится: номер проекта приходит из файла воркспейса, и чужой файл может назвать тот же. */
export interface PrelaunchPlace {
  readonly name: string;
  readonly repos: readonly string[];
}

export type PrelaunchAnswer = 'run' | 'skip' | 'cancel';

/** Раздел `state` плагина, нужный подтверждениям: только слой воркспейса. */
export interface ApprovalState {
  get(): Record<string, unknown>;
  set(layer: 'workspace', data: Record<string, unknown>): Promise<unknown>;
}

/** Имя и пути взяты из чужого файла: перенос строки и знаки направления подделали бы текст вопроса. */
const oneLine = (text: string): string => text.replace(/[\p{Cc}\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '?');
const shortName = (name: string): string => (name.length > SHOWN_LINE ? `${name.slice(0, SHOWN_LINE)}…` : name);

/** Вопрос в слое ядра: первой стоит «Отмена» - она с фокусом и она же ответ по Escape. */
export function prelaunchDialog(command: string, place: PrelaunchPlace): AskDialog {
  const head = [
    'Команда сохранена на этом компьютере, но для этого воркспейса с такими репозиториями ещё не подтверждена.',
    '',
    `Команда: ${command.length > SHOWN_COMMAND ? `${command.slice(0, SHOWN_COMMAND)}… (показана не вся)` : command}`,
    `Проект: ${shortName(oneLine(place.name))}`,
    'Репозитории:',
  ];
  const tail = ['', 'Команда выполнится в каталоге сессии с правами вашего пользователя и может запустить файлы из него. Если воркспейс или репозитории вам незнакомы, не выполняйте её.'];
  // Путь показывается целиком: обрезанная середина спрятала бы, чем чужой каталог отличается от своего. Не вошедшие в предел ядра считаются.
  let room = MAX_DIALOG_TEXT - [...head, ...tail].join('\n').length - 40;
  const shown: string[] = [];
  for (const repo of place.repos.slice(0, SHOWN_REPOS)) {
    const line = `  ${oneLine(repo)}`;
    if (line.length + 1 > room) break;
    room -= line.length + 1;
    shown.push(line);
  }
  const rest = place.repos.length - shown.length;
  return {
    kind: 'ask',
    title: 'Выполнить команду перед запуском Claude?',
    message: [...head, ...shown, ...(rest > 0 ? [`  и ещё ${String(rest)}`] : []), ...tail].join('\n').slice(0, MAX_DIALOG_TEXT),
    buttons: [
      { id: 'cancel', label: 'Отмена' },
      { id: 'run', label: 'Выполнить' },
      { id: 'skip', label: 'Запустить без команды' },
    ],
  };
}

export interface GateDeps {
  readonly store: PrelaunchStore;
  readonly state: ApprovalState;
  readonly fs: Pick<OsFs, 'realpath'>;
  /** Проект окна; `null` - такого нет. */
  project(projectId: string): Promise<PrelaunchPlace | null>;
  ask(command: string, place: PrelaunchPlace): Promise<PrelaunchAnswer>;
  log(message: string): void;
}

interface State {
  readonly command: string;
  readonly place: PrelaunchPlace;
  readonly key: string;
  readonly answer: 'run' | 'skip' | undefined;
}

const hex = async (text: string): Promise<string> =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), (byte) => byte.toString(16).padStart(2, '0')).join('');

/** Команда выполняется только там, где её подтвердил человек: сохранением в окне «Окружение» либо ответом на вопрос. */
export class PrelaunchGate {
  readonly #answers = new Map<string, 'run' | 'skip'>();
  readonly #asking = new Map<string, Promise<void>>();
  readonly #deps: GateDeps;
  #writes: Promise<unknown> = Promise.resolve();

  constructor(deps: GateDeps) {
    this.#deps = deps;
  }

  /** Физический путь: ссылка на репозиторий и сам репозиторий - одно место, а переставленная ссылка - другое. */
  async #canonical(dir: string): Promise<string> {
    try {
      return await this.#deps.fs.realpath(dir);
    } catch {
      return dir;
    }
  }

  /** Подтверждения - свёртки без текста команды; читаются при каждом обращении. */
  #approved(): string[] {
    const { approved } = this.#deps.state.get();
    return Array.isArray(approved) ? approved.filter((x): x is string => typeof x === 'string') : [];
  }

  async #state(projectId: string): Promise<State | null> {
    const command = await this.#deps.store.of(projectId);
    if (!command) return null;
    const found = await this.#deps.project(projectId);
    if (!found) throw new Error(REFUSED);
    const repos = [...new Set(await Promise.all(found.repos.map((r) => this.#canonical(r))))].sort();
    const key = await hex(JSON.stringify([projectId, repos, command]));
    return { command, place: { name: found.name, repos }, key, answer: this.#approved().includes(key) ? 'run' : this.#answers.get(key) };
  }

  // Сбой записи подтверждения не мешает запуску: ответ держится до закрытия приложения.
  async #approve(key: string): Promise<void> {
    const write = this.#writes.then(() => this.#deps.state.set('workspace', { approved: [...this.#approved().filter((x) => x !== key), key].slice(-MAX_APPROVALS) }));
    this.#writes = write.catch(() => undefined);
    try {
      await write;
    } catch (error) {
      this.#deps.log(`подтверждение команды перед запуском не записано: ${error instanceof Error ? error.message : String(error)}`);
      this.#answers.set(key, 'run');
    }
  }

  /** Сохранение из окна «Окружение»: команду набрал человек, она подтверждена для этого воркспейса. */
  async save(projectId: string, command: unknown): Promise<void> {
    const stored = await this.#deps.store.set(projectId, command);
    if (!stored) return;
    // Подтверждается то, что набрано, а не то, что окажется в файле: его правит и соседнее окно.
    const state = await this.#state(projectId);
    if (state && state.command === stored) await this.#approve(state.key);
  }

  /** Вопрос до запуска сессии; отказ - исключение. Одновременные запуски ждут один вопрос. */
  async ready(projectId: string): Promise<void> {
    const state = await this.#state(projectId);
    if (!state || state.answer) return;
    const { command, place, key } = state;
    let pending = this.#asking.get(key);
    if (!pending) {
      pending = this.#deps
        .ask(command, place)
        .then(async (answer) => {
          if (answer === 'run') await this.#approve(key);
          else if (answer === 'skip') this.#answers.set(key, 'skip');
          else throw new Error(REFUSED);
        })
        .finally(() => this.#asking.delete(key));
      this.#asking.set(key, pending);
    }
    await pending;
  }

  /** Команда для запуска в `cwd`; место сменилось после вопроса либо вопроса не было - отказ, а не запуск. */
  async command(projectId: string, cwd: string): Promise<string> {
    const state = await this.#state(projectId);
    if (!state) return '';
    if (!state.answer || !state.place.repos.includes(await this.#canonical(cwd))) throw new Error(REFUSED);
    return state.answer === 'skip' ? '' : state.command;
  }
}
