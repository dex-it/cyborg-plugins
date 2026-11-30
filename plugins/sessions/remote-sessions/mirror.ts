// Зеркало настройки Claude для хоста (FR-17017). Порт `buildMirror` и `marketplaceUrl` из src/main/remote/claude-config.ts ai-cyborg на файлы через `ctx.os.fs`.
// Отличия от ai-cyborg (все названы в README, «Решения M-05b»):
//   - читаются только пути, названные в `permissions.fs.read` манифеста (CLAUDE.md, settings.json, hooks, commands, agents, skills, output-styles, bin, plugins/known_marketplaces.json
//     и ~/.claude.json), без `.credentials.json`, истории и каталога projects (поэтому память проекта не отправляется);
//   - из ~/.claude.json берутся только серверы MCP, и без `env` и `headers` (в них токены);
//   - шлюз не отдаёт права файла и читает текст UTF-8: исполняемым считается файл с `#!` в начале, двоичный файл не отправляется.
import type { OsFs } from '@cyborg-harness/contracts';

export const MIRROR_MAX_BYTES = 20 * 1024 * 1024;
const MIRROR_DIRS = ['hooks', 'commands', 'agents', 'skills', 'output-styles', 'bin'];
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__']);

export interface MirrorFile {
  rel: string;
  mode: number;
  b64: string;
}

export type McpServer = Record<string, unknown>;

export interface MarketplaceSpec {
  name: string;
  source: string;
}

/** Настройка Claude оператора для хоста: файлы и плагины - в ~/.claude хоста, env и MCP - в память демона (только то, что человек отметил). */
export interface ClaudeMirror {
  hash: string;
  files: MirrorFile[];
  marketplaces: MarketplaceSpec[];
  plugins: string[];
  env: Record<string, string>;
  mcp: Record<string, McpServer>;
  /** Что на хост не уходит, с причиной: печатается во вкладку и в окно. */
  skipped: string[];
}

export interface ClaudeConfigPaths {
  home: string;
  configDir: string;
  claudeJson: string;
}

/** Часть `ctx.os.fs`, которой хватает сборке. */
export type MirrorFs = Pick<OsFs, 'readText' | 'list' | 'stat' | 'realpath'>;

type Json = Record<string, unknown>;
const enc = new TextEncoder();

/** base64 байтов без Buffer: плагину `node:*` нельзя. */
export function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

export function fromBase64(b64: string): Uint8Array {
  const text = atob(b64);
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === 'string' ? enc.encode(data) : data;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

async function readJson(fs: MirrorFs, file: string): Promise<Json | null> {
  try {
    const v = JSON.parse(await fs.readText(file)) as unknown;
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
}

interface WalkState {
  bytes: number;
  limit: number;
  over: boolean;
  seen: Set<string>;
  skipped: string[];
}

/** Текст, который прошёл UTF-8 без потерь: ядро читает файл как текст, и двоичный файл вернулся бы испорченным. */
const isText = (text: string): boolean => !text.includes('�') && !text.includes('\0');

async function addFile(fs: MirrorFs, file: string, rel: string, out: MirrorFile[], state: WalkState, size: number): Promise<void> {
  if (state.bytes + size > state.limit) {
    state.over = true;
    return;
  }
  const text = await fs.readText(file).catch(() => null);
  if (text === null) return;
  if (!isText(text)) {
    state.skipped.push(`файл ${rel}: двоичный, на хост не отправляется`);
    return;
  }
  const data = enc.encode(text);
  state.bytes += data.length;
  out.push({ rel, mode: text.startsWith('#!') ? 0o755 : 0o644, b64: toBase64(data) });
}

/** Файлы каталога по алфавиту, ссылки разыменованы; на первом файле сверх предела обход кончается. */
async function walk(fs: MirrorFs, dir: string, rel: string, out: MirrorFile[], state: WalkState): Promise<void> {
  if (state.over) return;
  let names: string[];
  try {
    const real = await fs.realpath(dir);
    if (state.seen.has(real)) return;
    state.seen.add(real);
    names = (await fs.list(dir)).map((e) => e.name).sort();
  } catch {
    return;
  }
  for (const name of names) {
    if (state.over) return;
    if (SKIP_DIRS.has(name)) continue;
    const full = `${dir}/${name}`;
    const r = rel ? `${rel}/${name}` : name;
    const st = await fs.stat(full).catch(() => null);
    if (st?.kind === 'dir') await walk(fs, full, r, out, state);
    else if (st?.kind === 'file') await addFile(fs, full, r, out, state, st.size);
  }
}

/** Абсолютный локальный HOME в командах: на хосте домашний каталог другой. */
function rehome(text: string, home: string, to: string): string {
  return home && home !== '/' ? text.split(`${home}/`).join(`${to}/`) : text;
}

function marketSource(source: unknown): string | null {
  if (!isObj(source)) return null;
  const ref = typeof source.ref === 'string' && source.ref ? `#${source.ref}` : '';
  if (source.source === 'github' && typeof source.repo === 'string') return `${source.repo}${ref}`;
  if ((source.source === 'git' || source.source === 'url') && typeof source.url === 'string') return `${source.url}${ref}`;
  return null;
}

/** settings.json для хоста: пути хуков от $HOME, без env и без плагинов локальных маркетплейсов. */
function hostSettings(settings: Json, home: string, local: Set<string>): Json {
  const out: Json = { ...settings };
  delete out.env;
  if (isObj(out.hooks)) {
    const hooks: Json = {};
    for (const [event, groups] of Object.entries(out.hooks)) {
      hooks[event] = Array.isArray(groups)
        ? groups.map((g) =>
            isObj(g) && Array.isArray(g.hooks)
              ? { ...g, hooks: g.hooks.map((h) => (isObj(h) && typeof h.command === 'string' ? { ...h, command: rehome(h.command, home, '$HOME') } : h)) }
              : g,
          )
        : groups;
    }
    out.hooks = hooks;
  }
  if (isObj(out.statusLine) && typeof out.statusLine.command === 'string') out.statusLine = { ...out.statusLine, command: rehome(out.statusLine.command, home, '$HOME') };
  if (isObj(out.enabledPlugins)) out.enabledPlugins = Object.fromEntries(Object.entries(out.enabledPlugins).filter(([id]) => !local.has(id.split('@')[1] ?? '')));
  if (isObj(out.extraKnownMarketplaces)) out.extraKnownMarketplaces = Object.fromEntries(Object.entries(out.extraKnownMarketplaces).filter(([name]) => !local.has(name)));
  return out;
}

/** Серверы MCP пользователя без `env` и `headers`: локальный HOME в команде stdio - в ~/, демон раскрывает его в свой. */
function userMcp(claudeJson: Json | null, home: string): Record<string, McpServer> {
  const servers = isObj(claudeJson?.mcpServers) ? claudeJson.mcpServers : {};
  const out: Record<string, McpServer> = {};
  for (const [name, server] of Object.entries(servers)) {
    if (!isObj(server) || name === 'cyborg') continue;
    const s: McpServer = { ...server };
    delete s.env;
    delete s.headers;
    if (typeof s.command === 'string') s.command = rehome(s.command, home, '~');
    if (Array.isArray(s.args)) s.args = s.args.map((a) => (typeof a === 'string' ? rehome(a, home, '~') : a));
    out[name] = s;
  }
  return out;
}

/** Хэш зеркала: файлы, маркетплейсы, плагины; env и серверы MCP в него не входят (они уходят со `spawn`, а не в ~/.claude). */
export function mirrorHash(files: readonly MirrorFile[], marketplaces: readonly MarketplaceSpec[], plugins: readonly string[]): Promise<string> {
  return sha256Hex(JSON.stringify({ files: files.map((f) => [f.rel, f.mode, f.b64]), marketplaces, plugins }));
}

/** Хэш пустого зеркала: так хост узнаёт, что отправленное прежде снято. */
export const emptyMirrorHash = (): Promise<string> => mirrorHash([], [], []);

/** Собирает зеркало асинхронно через шлюз ядра: пути вне `fs.read` манифеста дали бы `PermissionDenied`, но сборка к ним и не идёт. */
export async function buildMirror(fs: MirrorFs, paths: ClaudeConfigPaths): Promise<ClaudeMirror> {
  const { home, configDir } = paths;
  const skipped: string[] = [];
  const known = (await readJson(fs, `${configDir}/plugins/known_marketplaces.json`)) ?? {};
  const settings = await readJson(fs, `${configDir}/settings.json`);
  const extra = isObj(settings?.extraKnownMarketplaces) ? settings.extraKnownMarketplaces : {};
  const marketplaces: MarketplaceSpec[] = [];
  const local = new Set<string>();
  for (const [name, entry] of Object.entries({ ...extra, ...known }).sort(([a], [b]) => a.localeCompare(b))) {
    const source = marketSource(isObj(entry) ? entry.source : null);
    if (source && !source.startsWith('-')) marketplaces.push({ name, source });
    else local.add(name);
  }
  const enabled = isObj(settings?.enabledPlugins) ? settings.enabledPlugins : {};
  for (const id of Object.keys(enabled).sort()) {
    const market = id.split('@')[1] ?? '';
    if (enabled[id] === true && local.has(market)) skipped.push(`плагин ${id}: маркетплейс ${market} лежит на этой машине, на хост не переносится`);
  }
  const plugins = Object.keys(enabled)
    .filter((id) => enabled[id] === true && /^[\w.-]+@[\w.-]+$/.test(id) && !local.has(id.split('@')[1] ?? ''))
    .sort();
  const files: MirrorFile[] = [];
  const state: WalkState = { bytes: 0, limit: MIRROR_MAX_BYTES, over: false, seen: new Set(), skipped };
  const md = `${configDir}/CLAUDE.md`;
  const mdStat = await fs.stat(md).catch(() => null);
  if (mdStat?.kind === 'file') await addFile(fs, md, 'CLAUDE.md', files, state, mdStat.size);
  if (settings) {
    const data = enc.encode(JSON.stringify(hostSettings(settings, home, local), null, 2));
    state.bytes += data.length;
    files.push({ rel: 'settings.json', mode: 0o644, b64: toBase64(data) });
  }
  for (const dir of MIRROR_DIRS) await walk(fs, `${configDir}/${dir}`, dir, files, state);
  if (state.over) skipped.push(`настройка Claude больше ${MIRROR_MAX_BYTES / 1024 / 1024} МиБ: часть файлов на хост не ушла`);
  const env: Record<string, string> = {};
  if (isObj(settings?.env)) for (const [k, v] of Object.entries(settings.env)) if (typeof v === 'string') env[k] = rehome(v, home, '~');
  return { hash: await mirrorHash(files, marketplaces, plugins), files, marketplaces, plugins, env, mcp: userMcp(await readJson(fs, paths.claudeJson), home), skipped };
}

/** Адрес маркетплейса для сбора git-доступа: github-источник owner/repo - в https. */
export function marketplaceUrl(source: string): string {
  const bare = source.replace(/#.*$/, '');
  return /^[\w.-]+\/[\w.-]+$/.test(bare) ? `https://github.com/${bare}.git` : bare;
}

/** Размер файла зеркала в байтах по его base64. */
export const fileSize = (f: MirrorFile): number => Math.floor((f.b64.length * 3) / 4) - (f.b64.endsWith('==') ? 2 : f.b64.endsWith('=') ? 1 : 0);

/** Выбор человека: что из потенциально секретного уходит. По умолчанию ничего. */
export interface MirrorConsent {
  enabled: boolean;
  /** Имена серверов MCP, отмеченные для отправки (без env и headers). */
  mcp: string[];
  /** Имена переменных `env` из settings.json, отмеченные для отправки. */
  env: string[];
}

export const NO_CONSENT: MirrorConsent = { enabled: false, mcp: [], env: [] };

/** Что окно показывает человеку перед включением. */
export interface MirrorPreview {
  enabled: boolean;
  /** Подпись содержимого: команда включения принимает только ту, что видел человек. */
  seen: string;
  files: { rel: string; size: number; mode: number }[];
  bytes: number;
  limit: number;
  marketplaces: MarketplaceSpec[];
  plugins: string[];
  mcp: { name: string; line: string; selected: boolean }[];
  env: { name: string; selected: boolean }[];
  skipped: string[];
}

/** Строка сервера MCP для окна: команда с аргументами либо адрес; `env` и `headers` отброшены ещё при сборке. */
function mcpLine(server: McpServer): string {
  if (typeof server.url === 'string') return String(server.url);
  const args = Array.isArray(server.args) ? server.args.map(String) : [];
  return [typeof server.command === 'string' ? server.command : '?', ...args].join(' ');
}

export function previewOf(mirror: ClaudeMirror, consent: MirrorConsent): MirrorPreview {
  const files = mirror.files.map((f) => ({ rel: f.rel, size: fileSize(f), mode: f.mode }));
  return {
    enabled: consent.enabled,
    seen: mirror.hash,
    files,
    bytes: files.reduce((sum, f) => sum + f.size, 0),
    limit: MIRROR_MAX_BYTES,
    marketplaces: mirror.marketplaces,
    plugins: mirror.plugins,
    mcp: Object.entries(mirror.mcp).map(([name, server]) => ({ name, line: mcpLine(server), selected: consent.mcp.includes(name) })),
    env: Object.keys(mirror.env).map((name) => ({ name, selected: consent.env.includes(name) })),
    skipped: mirror.skipped,
  };
}

/** Что уходит со `spawn`: только отмеченное человеком. */
export function chosen(mirror: ClaudeMirror, consent: MirrorConsent): { env: Record<string, string>; mcp: Record<string, McpServer> } {
  return {
    env: Object.fromEntries(Object.entries(mirror.env).filter(([name]) => consent.env.includes(name))),
    mcp: Object.fromEntries(Object.entries(mirror.mcp).filter(([name]) => consent.mcp.includes(name))),
  };
}
