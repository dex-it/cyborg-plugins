// Записи сценариев: каталог `S<NN>-<имя>/` с manifest.json и, у проигрываемых, эталоном (expect.json, cli.json, events.jsonl, output.txt) и scenario.ts (шаги).
// Формат - parity/README.md.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

export type Status = 'played' | 'deferred' | 'withdrawn';

export interface Manifest {
  /** Версия формата записи. */
  format: 1;
  id: string;
  title: string;
  about: string;
  /** `played` - играется; `deferred` - ждёт плагины из `waits`; `withdrawn` - снят решением `decision`. */
  status: Status;
  /** `ai-cyborg` - эталон снят с поведения ai-cyborg (`source.json` рядом); `new` - у ai-cyborg базы нет, эталон выписан по требованиям. */
  baseline: 'ai-cyborg' | 'new';
  /** Версия Claude Code, на которой снята запись; null - сценарий claude не запускает. */
  claudeCode: string | null;
  source?: { commit: string; file: string; recordedOn: string };
  requirements?: string[];
  waits?: string[];
  decision?: string;
  /** Что из сценария прежней записи здесь не проверяется и почему. */
  notPlayed?: string[];
}

export interface Record_ {
  readonly dir: string;
  readonly name: string;
  readonly manifest: Manifest;
}

const number = (name: string): number => Number(/^S(\d+)/.exec(name)?.[1]);

export function readRecords(root: string): Record_[] {
  return readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^S\d+-/.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => number(a) - number(b))
    .map((name) => {
      const dir = path.join(root, name);
      const manifest = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as Manifest;
      return { dir, name, manifest };
    });
}

/** Запись выбирается по номеру: S1 и S01 - одна, S1 не захватывает S10-S19; номер без записи - ошибка, а не пустой зелёный прогон. */
export function selectRecords(all: readonly Record_[], wanted: readonly string[]): { records: Record_[]; missing: string[] } {
  const missing = wanted.filter((w) => !all.some((r) => number(r.name) === number(w)));
  return { records: all.filter((r) => wanted.length === 0 || wanted.some((w) => number(w) === number(r.name))), missing };
}

const json = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8')) as unknown;

/** `output.txt`: вывод pty по сессиям, перед выводом каждой - строка `=== CC<n>`. */
export function parseOutput(text: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  let current: string[] | undefined;
  for (const line of text.replace(/\n$/, '').split('\n')) {
    const head = /^=== (CC\d+)$/.exec(line);
    if (head?.[1]) current = out[head[1]] = [];
    else if (line !== '' || current !== undefined) current?.push(line);
  }
  return out;
}

export const formatOutput = (sessions: Record<string, readonly string[]>): string =>
  Object.entries(sessions)
    .map(([id, lines]) => `=== ${id}\n${lines.map((l) => `${l}\n`).join('')}`)
    .join('');

/** `events.jsonl`: события хуков, `{"session":"CC1", ...событие}` по строке. */
export function parseHooks(text: string): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const line of text.split('\n').filter((l) => l.trim() !== '')) {
    const { session, ...event } = JSON.parse(line) as { session: string };
    (out[session] ??= []).push(event);
  }
  return out;
}

export const formatHooks = (sessions: Record<string, readonly unknown[]>): string =>
  Object.entries(sessions)
    .flatMap(([session, events]) => events.map((e) => `${JSON.stringify({ session, ...(e as object) })}\n`))
    .join('');

/** Эталон записи одним деревом: expect.json плюс `cli`, `output`, `hooks` из своих файлов. Файла нет - части нет. */
export function readExpected(record: Record_): Record<string, unknown> {
  const file = (name: string): string => path.join(record.dir, name);
  const out: Record<string, unknown> = { ...(json(file('expect.json')) as Record<string, unknown>) };
  if (existsSync(file('cli.json'))) out.cli = json(file('cli.json'));
  if (existsSync(file('output.txt'))) out.output = parseOutput(readFileSync(file('output.txt'), 'utf8'));
  if (existsSync(file('events.jsonl'))) out.hooks = parseHooks(readFileSync(file('events.jsonl'), 'utf8'));
  return out;
}

const PART_FILES: Record<string, string> = { cli: 'cli.json', output: 'output.txt', hooks: 'events.jsonl' };

/** Наблюдение прогона в тех же файлах, что и запись: `--dump` для разбора расхождения и сознательного обновления эталона. */
export function toFiles(observed: Record<string, unknown>): Record<string, string> {
  const files: Record<string, string> = {};
  const rest = Object.fromEntries(Object.entries(observed).filter(([key]) => !(key in PART_FILES)));
  files['expect.json'] = `${JSON.stringify(rest, null, 2)}\n`;
  if (observed.cli) files['cli.json'] = `${JSON.stringify(observed.cli, null, 2)}\n`;
  if (observed.output) files['output.txt'] = formatOutput(observed.output as Record<string, string[]>);
  if (observed.hooks) files['events.jsonl'] = formatHooks(observed.hooks as Record<string, unknown[]>);
  return files;
}
