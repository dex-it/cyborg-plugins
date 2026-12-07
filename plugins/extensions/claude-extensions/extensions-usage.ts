// Перенос src/main/extensions-usage.ts ai-cyborg: файлы читаются и пишутся через шлюз ядра (`UsageFs`), строки - кусками `readSlice`.

import type { OsFs } from '@cyborg-harness/contracts';
import { mapLimit } from './extensions-read.ts';
import { basename, dirname, join } from './paths.ts';
import type { UsageCount, UsageReply } from './shared.ts';

export type UsageFs = Pick<OsFs, 'list' | 'stat' | 'readSlice' | 'readText' | 'writeText' | 'mkdir'>;

/** Ключ вызова и его время, мс. */
export interface Call {
  key: string;
  at: number;
}

const TOOL_USE = '"tool_use"';
const COMMAND = '<command-name>';
// Снимок запроса к API - мегабайты переписки: префикс отсекает его до JSON.parse.
const REQUEST_SNAPSHOT = '{"type":"api-request';
const COMMAND_NAME = /<command-name>\/([^<\s]+)<\/command-name>/g;
const CACHE_VERSION = 1;
const READ_PARALLEL = 8;
const CHUNK = 1024 * 1024;
/** Пределы кэша: журналов (берутся самые свежие) и разных вызовов в одном журнале. Удалённые журналы из кэша уходят. */
export const MAX_FILES = 20_000;
export const MAX_KEYS_PER_FILE = 500;
const MAX_KEY_LENGTH = 200;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function toolCall(block: Record<string, unknown>): string | null {
  const name = block.name;
  const input = isObject(block.input) ? block.input : {};
  if (name === 'Skill' && typeof input.skill === 'string') return `/${input.skill.replace(/^\//, '')}`;
  if ((name === 'Agent' || name === 'Task') && typeof input.subagent_type === 'string') return `agent:${input.subagent_type}`;
  if (typeof name === 'string' && name.startsWith('mcp__')) {
    const end = name.lastIndexOf('__');
    return end > 5 ? `mcp:${name.slice(5, end)}` : null;
  }
  return null;
}

/** Вызовы в строке журнала: инструменты Skill, Agent и MCP в ответе модели, набранная человеком команда. */
export function callsOfLine(line: string): Call[] {
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return [];
  }
  if (!isObject(entry) || !isObject(entry.message)) return [];
  const at = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) || 0 : 0;
  const content = entry.message.content;
  const out: Call[] = [];
  if (entry.type === 'assistant' && Array.isArray(content)) {
    for (const block of content) {
      if (!isObject(block) || block.type !== 'tool_use') continue;
      const key = toolCall(block);
      if (key) out.push({ key, at });
    }
  } else if (entry.type === 'user') {
    const texts = typeof content === 'string' ? [content] : Array.isArray(content) ? content.filter(isObject).map((b) => (typeof b.text === 'string' ? b.text : '')) : [];
    for (const text of texts) for (const m of text.matchAll(COMMAND_NAME)) out.push({ key: `/${m[1]}`, at });
  }
  return out;
}

type Counts = Record<string, [count: number, last: number]>;

function add(counts: Counts, calls: Call[]): void {
  for (const { key, at } of calls) {
    const prev = Object.hasOwn(counts, key) ? counts[key] : undefined;
    if (prev) {
      prev[0]++;
      if (at > prev[1]) prev[1] = at;
    } else if (key.length <= MAX_KEY_LENGTH && Object.keys(counts).length < MAX_KEYS_PER_FILE) counts[key] = [1, at];
  }
}

/** Читает строки с байта from до последнего перевода строки до to и возвращает, докуда дочитано. */
async function readLines(fs: UsageFs, file: string, from: number, to: number, counts: Counts): Promise<number> {
  const encoder = new TextEncoder();
  let position = from;
  let consumed = from;
  let rest = '';
  while (position < to) {
    const slice = await fs.readSlice(file, position, Math.max(4, Math.min(CHUNK, to - position)));
    if (!slice.bytes) break;
    const last = slice.text.lastIndexOf('\n');
    if (last >= 0) consumed = position + encoder.encode(slice.text.slice(0, last + 1)).length;
    position += slice.bytes;
    const lines = (rest + slice.text).split('\n');
    rest = lines.pop() ?? '';
    for (const line of lines) {
      if ((line.includes(TOOL_USE) || line.includes(COMMAND)) && !line.startsWith(REQUEST_SNAPSHOT)) add(counts, callsOfLine(line));
    }
  }
  return consumed;
}

async function journals(fs: UsageFs, dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (current: string): Promise<void> => {
    const entries = await fs.list(current).catch(() => []);
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.kind === 'dir') await walk(full);
      else if (entry.kind === 'file' && entry.name.endsWith('.jsonl')) out.push(full);
    }
  };
  await walk(dir);
  return out;
}

export interface FileState {
  size: number;
  mtimeMs: number;
  offset: number;
  counts: Counts;
}

interface CacheFile {
  version: number;
  files: Record<string, FileState>;
}

/** Счётчики по журналам сессий (и субагентов) Claude Code; кэш в userData, потому что первый проход по гигабайтам журналов идёт десятки секунд. */
export class UsageStore {
  private cache: CacheFile | null = null;
  private running: Promise<UsageReply> | null = null;

  private readonly projectsDir: string;
  private readonly cacheFile: string;
  private readonly fs: UsageFs;

  constructor(projectsDir: string, cacheFile: string, fs: UsageFs) {
    this.projectsDir = projectsDir;
    this.cacheFile = cacheFile;
    this.fs = fs;
  }

  read(): Promise<UsageReply> {
    this.running ??= this.scan().finally(() => (this.running = null));
    return this.running;
  }

  private async load(): Promise<CacheFile> {
    if (this.cache) return this.cache;
    try {
      const raw = JSON.parse(await this.fs.readText(this.cacheFile)) as CacheFile;
      if (raw.version === CACHE_VERSION && isObject(raw.files)) return (this.cache = raw);
    } catch {
      // Нет кэша или он повреждён: журналы читаются заново.
    }
    return (this.cache = { version: CACHE_VERSION, files: {} });
  }

  private async scan(): Promise<UsageReply> {
    const cache = await this.load();
    const files = await journals(this.fs, this.projectsDir);
    const next: Record<string, FileState> = {};
    let changed = files.length !== Object.keys(cache.files).length;
    let error: string | undefined;
    await mapLimit(files, READ_PARALLEL, async (file) => {
      try {
        const stat = await this.fs.stat(file);
        const prev = cache.files[file];
        if (prev && prev.size === stat.size && prev.mtimeMs === stat.mtimeMs) {
          next[file] = prev;
          return;
        }
        // Журнал дописывается в конец; короче прочитанного - переписан и читается заново.
        const resume = prev && stat.size >= prev.offset;
        const counts: Counts = resume ? structuredClone(prev.counts) : {};
        const offset = await readLines(this.fs, file, resume ? prev.offset : 0, stat.size, counts);
        next[file] = { size: stat.size, mtimeMs: stat.mtimeMs, offset, counts };
        changed = true;
      } catch (e) {
        error ??= `Журнал ${basename(file)} не прочитан: ${e instanceof Error ? e.message : String(e)}`;
      }
    });
    cache.files = newest(next, MAX_FILES);
    if (changed) {
      try {
        await this.fs.mkdir(dirname(this.cacheFile));
        await this.fs.writeText(this.cacheFile, JSON.stringify(cache));
      } catch {
        // Без кэша счёт верен, следующий запуск лишь прочитает журналы заново.
      }
    }
    return { calls: total(Object.values(next)), files: files.length, ...(error ? { error } : {}) };
  }
}

/** Самые свежие по времени правки; лишние не кэшируются и перечитаются в следующий раз. */
export function newest(files: Record<string, FileState>, limit: number): Record<string, FileState> {
  const entries = Object.entries(files);
  return entries.length <= limit ? files : Object.fromEntries(entries.sort((a, b) => b[1].mtimeMs - a[1].mtimeMs).slice(0, limit));
}

function total(states: FileState[]): Record<string, UsageCount> {
  const out: Record<string, UsageCount> = {};
  for (const state of states) {
    for (const [key, [count, last]] of Object.entries(state.counts)) {
      const prev = Object.hasOwn(out, key) ? out[key] : undefined;
      if (prev) {
        prev.count += count;
        if (last > prev.last) prev.last = last;
      } else out[key] = { count, last };
    }
  }
  return out;
}
