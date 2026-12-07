// Фоновые команды действий: своя группа процессов, «Идёт», «Остановить», итог (FR-22013, NFR-22003). Перенос src/main/action-jobs.ts ai-cyborg (0406ec7)
// на `ctx.os.process.spawn`: группу, SIGTERM и SIGKILL через 2 с даёт ядро, а остаток группы после выхода команды снимает сама обёртка (`JOB_SCRIPT`),
// потому что о выходе оболочки ядро сообщает только после закрытия её вывода.

import { NO_OUTPUT, OutputTail, resultTitle, type JobEnd } from './action-tail.ts';

/**
 * Закреплённый скрипт правила `process` манифеста: `$SHELL -lc <он> cyborg-action <команда> <значения...>`.
 * Команда приходит первым аргументом и исполняется в подоболочке, где `$1..` - значения подстановок; ввода нет, stderr идёт в тот же поток, что stdout.
 * TERM ловится (не игнорируется: в подоболочке он снова действует по умолчанию), поэтому после «Остановить» обёртка доживает до уборки.
 * Уборка: оставшимся в группе TERM, глухим к нему - KILL через 2 с. `-$$` - группа самой обёртки: не будь она лидером группы, сигнал не уйдёт никому.
 */
export const JOB_SCRIPT = [
  'exec </dev/null 2>&1',
  'cyborg_command=$1',
  'shift',
  'trap : TERM',
  '( eval "$cyborg_command" )',
  'cyborg_status=$?',
  "trap '' TERM",
  '( sleep 2; kill -KILL -$$ ) >/dev/null 2>&1 &',
  'kill -TERM -$$ 2>/dev/null',
  'exit "$cyborg_status"',
].join('\n');

/** Аргументы после программы: значения уходят отдельными параметрами, а не текстом команды (NFR-22001). */
export function jobArgs(script: string, values: readonly string[]): string[] {
  return ['-lc', JOB_SCRIPT, 'cyborg-action', script, ...values];
}

export interface JobView {
  id: number;
  label: string;
  state: 'running' | 'done';
  title: string;
  lines: string[];
}

/** То, что нужно от `SpawnedProcess` ядра. */
export interface JobProcess {
  onData(listener: (chunk: Uint8Array) => void): unknown;
  onStderr(listener: (text: string) => void): unknown;
  onExit(listener: (exit: { code: number | null; signal: string | null }) => void): unknown;
  /** Всей группе: TERM, глухим - KILL. */
  kill(): unknown;
}

export interface JobsDeps {
  spawn(args: string[], cwd: string): Promise<JobProcess>;
  /** Реестр изменился: перемены уходят только в окно, не в сессию (ST-22005 AC-9). */
  emit(list: JobView[]): void;
}

export type JobRequest = { key: string; label: string; script: string; values: readonly string[]; cwd: string };

interface Job {
  id: number;
  key: string;
  label: string;
  process?: JobProcess;
  tail: OutputTail;
  state: 'running' | 'done';
  title: string;
  lines: string[];
  stopped: boolean;
}

export class ActionJobs {
  readonly #deps: JobsDeps;
  readonly #jobs: Job[] = [];
  #seq = 0;
  #quitting = false;

  constructor(deps: JobsDeps) {
    this.#deps = deps;
  }

  start(req: JobRequest): { id: number } | { busy: number } {
    const busy = this.#jobs.find((j) => j.state === 'running' && j.key === req.key);
    if (busy) return { busy: busy.id };
    const job: Job = { id: ++this.#seq, key: req.key, label: req.label, tail: new OutputTail(), state: 'running', title: `Идёт: ${req.label}`, lines: [], stopped: false };
    this.#jobs.push(job);
    this.#emit();
    void this.#launch(job, req);
    return { id: job.id };
  }

  async #launch(job: Job, req: JobRequest): Promise<void> {
    let child: JobProcess;
    try {
      child = await this.#deps.spawn(jobArgs(req.script, req.values), req.cwd);
    } catch (error) {
      this.#end(job, { code: null, signal: null, stopped: false, spawnError: error instanceof Error ? error.message : String(error) });
      return;
    }
    job.process = child;
    const push = (chunk: Uint8Array): void => {
      if (job.state === 'running') job.tail.push(chunk);
    };
    child.onData(push);
    // До `exec 2>&1` в stderr пишет только профиль оболочки входа.
    child.onStderr((text) => push(new TextEncoder().encode(text)));
    child.onExit(({ code, signal }) => this.#end(job, { code, signal, stopped: job.stopped }));
    // «Остановить» или выход пришли, пока процесс запускался.
    if (job.stopped || this.#quitting) child.kill();
  }

  stop(id: number): void {
    const job = this.#jobs.find((j) => j.id === id);
    if (!job || job.state !== 'running' || job.stopped) return;
    job.stopped = true;
    job.process?.kill();
  }

  close(id: number): void {
    const i = this.#jobs.findIndex((j) => j.id === id);
    if (i < 0 || this.#jobs[i]?.state !== 'done') return;
    this.#jobs.splice(i, 1);
    this.#emit();
  }

  list(): JobView[] {
    return this.#jobs.map((j) => ({ id: j.id, label: j.label, state: j.state, title: j.title, lines: j.lines.slice() }));
  }

  count(): number {
    return this.#jobs.filter((j) => j.state === 'running').length;
  }

  /** Выгрузка плагина и выход: снятые итогов не дают. */
  killAll(): void {
    this.#quitting = true;
    for (const job of this.#jobs) if (job.state === 'running') job.process?.kill();
  }

  #end(job: Job, end: JobEnd): void {
    if (job.state !== 'running') return;
    job.state = 'done';
    job.title = resultTitle(job.label, end);
    const lines = job.tail.finish();
    job.lines = lines.length ? lines : [NO_OUTPUT];
    this.#emit();
  }

  #emit(): void {
    if (!this.#quitting) this.#deps.emit(this.list());
  }
}
