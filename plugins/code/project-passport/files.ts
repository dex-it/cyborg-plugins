// Файлы паспорта в репозитории (ai-cyborg: src/main/passport.ts, ADR-0023): проверка файлов способностей, ссылки на документы, указатель неглавного репозитория
// и состояние `.cyborg/passport/state.json`. Всё чтение и запись - через шлюз ядра (`ctx.os.fs`). Содержимое паспорта плагин не пишет, только состояние (D-23, D-46).

import type { OsFs } from '@cyborg-harness/contracts';
import { capabilityById, emptyState, fileReasons, INDEX_FILE, PASSPORT_DIR, STATE_FILE, type Capability, type FileReason, type PassportState, type ProbeEntry } from './model.ts';
import { inside, resolve } from './paths.ts';

export type PassportFs = Pick<OsFs, 'list' | 'stat' | 'realpath' | 'readText' | 'writeText' | 'mkdir'>;

// Ответ и источник агента - недоверенный текст: режутся по длине, пределов на файлы паспорта нет (D-20).
export const MAX_ANSWER = 2000;
export const MAX_SOURCE = 500;

export const passportDir = (repo: string): string => `${repo.replace(/\/+$/, '')}/${PASSPORT_DIR}`;
export const stateFile = (repo: string): string => `${passportDir(repo)}/${STATE_FILE}`;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
export const codeOf = (e: unknown): string => String((e as { code?: unknown } | null)?.code ?? '');

/** Состояние из текста файла; не по форме - причина строкой, лишние поля отбрасываются. */
export function parseState(text: string): PassportState | string {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return `не разобрано: ${messageOf(error)}`;
  }
  if (!isRecord(raw)) return 'корень не объект';
  const state = emptyState();
  if (isRecord(raw.probe) && isRecord(raw.probe.outcomes)) {
    const outcomes: Record<string, ProbeEntry> = {};
    for (const [id, entry] of Object.entries(raw.probe.outcomes)) {
      if (!capabilityById(id) || !isRecord(entry)) continue;
      const outcome = entry.outcome;
      if (outcome !== 'found' && outcome !== 'invented' && outcome !== 'unknown') continue;
      outcomes[id] = {
        outcome,
        answer: typeof entry.answer === 'string' ? entry.answer.slice(0, MAX_ANSWER) : '',
        source: typeof entry.source === 'string' ? entry.source.slice(0, MAX_SOURCE) : '',
        ...(entry.confirmed === true ? { confirmed: true } : {}),
      };
    }
    state.probe = { at: typeof raw.probe.at === 'string' ? raw.probe.at : '', outcomes };
  }
  if (isRecord(raw.approxConfirmed)) {
    for (const [id, hash] of Object.entries(raw.approxConfirmed)) if (capabilityById(id) && typeof hash === 'string') state.approxConfirmed[id] = hash;
  }
  if (isRecord(raw.closed)) {
    for (const [id, entry] of Object.entries(raw.closed)) {
      if (!capabilityById(id) || !isRecord(entry) || typeof entry.hash !== 'string') continue;
      state.closed[id] = {
        hash: entry.hash,
        answer: typeof entry.answer === 'string' ? entry.answer.slice(0, MAX_ANSWER) : '',
        source: typeof entry.source === 'string' ? entry.source.slice(0, MAX_SOURCE) : '',
        at: typeof entry.at === 'string' ? entry.at : '',
      };
    }
  }
  if (Array.isArray(raw.notNeeded)) state.notNeeded = [...new Set(raw.notNeeded.filter((id): id is string => typeof id === 'string' && !!capabilityById(id)))];
  return state;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sortKeys(value[k])]));
}

export interface Loaded {
  readonly state: PassportState;
  readonly problem: string | null;
}

/**
 * Состояние репозитория: файла нет - пустое; повреждён - пустое и `problem`, перезаписывать его молча нельзя.
 * Ссылка на месте `.cyborg`, `.cyborg/passport` или `state.json` увела бы чтение и запись в другое место: вид записи берётся из списка каталога.
 */
export async function loadState(fs: PassportFs, repo: string): Promise<Loaded> {
  const none: Loaded = { state: emptyState(), problem: null };
  const linked = (path: string): Loaded => ({ state: emptyState(), problem: `${path} - символьная ссылка, состояние паспорта не читается` });
  let text: string;
  try {
    let dir = repo.replace(/\/+$/, '');
    for (const name of PASSPORT_DIR.split('/')) {
      const entry = (await fs.list(dir)).find((e) => e.name === name);
      dir = `${dir}/${name}`;
      if (entry?.kind === 'link') return linked(dir);
      if (entry?.kind !== 'dir') return none;
    }
    const entry = (await fs.list(dir)).find((e) => e.name === STATE_FILE);
    if (!entry) return none;
    if (entry.kind === 'link') return linked(stateFile(repo));
    text = await fs.readText(stateFile(repo));
  } catch (error) {
    if (codeOf(error) === 'NotFound') return none;
    return { state: emptyState(), problem: `состояние паспорта не прочитано (${codeOf(error) || messageOf(error)})` };
  }
  const parsed = parseState(text);
  return typeof parsed === 'string' ? { state: emptyState(), problem: `состояние паспорта в ${repo} ${parsed}` } : { state: parsed, problem: null };
}

/** Запись состояния только в каталог паспорта и атомарно (`fs.writeText` ядра); повреждённое состояние не затирается (ADR-0014 п.4). */
export async function saveState(fs: PassportFs, repo: string, change: (state: PassportState) => void): Promise<void> {
  const { state, problem } = await loadState(fs, repo);
  if (problem) throw new Error(`${problem}: исправьте файл ${STATE_FILE}, запись не выполнена`);
  change(state);
  state.notNeeded = [...new Set(state.notNeeded)].sort();
  await fs.mkdir(passportDir(repo));
  if ((await fs.realpath(passportDir(repo))) !== passportDir(await fs.realpath(repo))) throw new Error(`${PASSPORT_DIR} ведёт за пределы репозитория: запись не выполнена`);
  await fs.writeText(stateFile(repo), JSON.stringify(sortKeys(state), null, 2));
}

export async function sha256(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Содержимое файла способности: null - файла нет; ссылка за каталог паспорта не читается (NFR-20002). */
export async function readCapabilityFile(fs: PassportFs, repo: string, cap: Capability): Promise<{ content: string | null; problem?: string }> {
  const dir = passportDir(repo);
  const outside = { content: null, problem: `${cap.file}: символьная ссылка за пределы каталога паспорта не читается` };
  try {
    const real = await fs.realpath(`${dir}/${cap.file}`);
    if (!inside(real, await fs.realpath(dir))) return outside;
    if ((await fs.stat(real)).kind !== 'file') return { content: null, problem: `${cap.file}: не файл` };
    return { content: await fs.readText(real) };
  } catch (error) {
    const code = codeOf(error);
    if (code === 'NotFound') return { content: null };
    // Шлюз не пускает за репозитории проектов: цель ссылки там.
    if (code === 'PermissionDenied') return outside;
    return { content: null, problem: `${cap.file}: не прочитан (${code || messageOf(error)})` };
  }
}

/** Адреса Markdown-ссылок текста: без якоря, без URL со схемой, с раскодированными `%xx`. */
function links(content: string): string[] {
  const out: string[] = [];
  for (const match of content.matchAll(/\]\(([^)\s]+)\)/g)) {
    const href = (match[1] ?? '').split('#')[0] ?? '';
    if (!href || /^[a-z][a-z0-9+.-]*:/i.test(href)) continue;
    try {
      out.push(decodeURI(href));
    } catch {
      // негодный адрес не считается ссылкой
    }
  }
  return out;
}

/** Паспорт - указатель на документы (D-52): нужна Markdown-ссылка (путь от каталога паспорта или от корня репозитория) на существующий файл или каталог внутри репозитория, но не в самом каталоге паспорта. */
export async function docLinkOk(fs: PassportFs, repo: string, content: string): Promise<boolean> {
  let realRepo: string;
  try {
    realRepo = await fs.realpath(repo);
  } catch {
    return false;
  }
  const own = passportDir(realRepo);
  for (const href of links(content)) {
    for (const target of [resolve(passportDir(repo), href), resolve(repo, href.replace(/^\/+/, ''))]) {
      try {
        const real = await fs.realpath(target);
        if (real === realRepo || !inside(real, realRepo) || inside(real, own)) continue;
        return true;
      } catch {
        // нет такого пути или он вне репозиториев: этот вариант не считается
      }
    }
  }
  return false;
}

export interface CapabilityFile {
  readonly content: string | null;
  readonly hash: string | null;
  readonly problem?: string;
  /** Все причины пробела по файлу (FR-20002). */
  readonly all: readonly FileReason[];
}

/** Файл способности в дереве `dir`: содержимое, хеш и все причины пробела; одна проверка для окна, списка и закрытия пункта. */
export async function capabilityFile(fs: PassportFs, dir: string, cap: Capability, state: PassportState): Promise<CapabilityFile> {
  const file = await readCapabilityFile(fs, dir, cap);
  const hash = file.content === null ? null : await sha256(file.content);
  const confirmed = hash !== null && state.approxConfirmed[cap.id] === hash;
  const all = fileReasons(file.content, confirmed, file.content === null || (await docLinkOk(fs, dir, file.content)));
  return { content: file.content, hash, all, ...(file.problem !== undefined && { problem: file.problem }) };
}

/** Указатель неглавного репозитория: Markdown-ссылка, чей путь от каталога index.md ведёт в index.md главного (FR-20009). */
export async function pointerOk(fs: PassportFs, repo: string, main: string): Promise<boolean> {
  let text: string;
  try {
    text = await fs.readText(`${passportDir(repo)}/${INDEX_FILE}`);
  } catch {
    return false;
  }
  const target = `${passportDir(main)}/${INDEX_FILE}`;
  return links(text).some((href) => resolve(passportDir(repo), href) === target);
}
