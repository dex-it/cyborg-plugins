/**
 * Сводка магазинов, плагинов, скиллов и MCP для окна «Расширения» (фича 14). Список плагинов и магазинов даёт сам Claude Code
 * (`claude plugin list --json`, `claude plugin marketplace list --json`), состав - файлы плагинов, MCP - файлы настроек.
 * Ничего не пишется, серверы MCP не запускаются: связь проверяет только probeMcp по просьбе человека (ADR-0018).
 * Перенос src/main/extensions.ts ai-cyborg: `claude` запускает шлюз ядра (`ctx.os.process`) тем же `$SHELL -lc`, файлы читает `ctx.os.fs`.
 */

import type { PluginOs } from '@cyborg-harness/contracts';
import {
  MAX_NAME_LENGTH,
  type ClaudeInfo,
  type Component,
  type ExtensionsReply,
  type InstalledPlugin,
  type Marketplace,
  type McpHealth,
  type McpServer,
  type ProbeEntry,
  type ProbeReply,
  type Scope,
  type StandaloneComponent,
} from './shared.ts';
import { basename, dirname, join } from './paths.ts';
import {
  approvalOf,
  codeOf,
  describeSource,
  mapLimit,
  mcpServersOf,
  parseJson,
  readCatalog,
  readClaudeJson,
  readComponents,
  readJson,
  readSettings,
  readSyncedSkills,
  type ClaudeJson,
  type ReadFs,
  type SettingsFile,
} from './extensions-read.ts';

export interface ClaudeResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** claude не найден в PATH пользователя. */
  missing: boolean;
  timedOut: boolean;
}

/** Запуск `claude <args>` в каталоге cwd. */
export type ClaudeRunner = (args: string[], cwd: string, timeoutMs: number) => Promise<ClaudeResult>;

export interface ExtensionsEnv {
  run: ClaudeRunner;
  fs: ReadFs;
  home: string;
  /** Конфигурация Claude Code пользователя; по умолчанию ~/.claude, переопределяется CLAUDE_CONFIG_DIR. */
  configDir: string;
  /** Файл ~/.claude.json (серверы MCP пользователя и проектов). */
  claudeJson: string;
  /** Каталог вне репозиториев: из него `claude` видит только настройки пользователя. */
  neutralDir: string;
  /** Каталог организации с managed-mcp.json; null - платформа без него. */
  managedDir: string | null;
}

const LIST_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 90_000;
const PLUGIN_LIST_PARALLEL = 4;

/** Пути Claude Code на этой машине: CLAUDE_CONFIG_DIR меняет и каталог, и место ~/.claude.json. */
export function claudePaths(home: string, env: { CLAUDE_CONFIG_DIR?: string | undefined }, platform: string): Pick<ExtensionsEnv, 'configDir' | 'claudeJson' | 'managedDir'> {
  const custom = env.CLAUDE_CONFIG_DIR;
  return {
    configDir: custom || join(home, '.claude'),
    claudeJson: custom ? join(custom, '.claude.json') : join(home, '.claude.json'),
    managedDir: platform === 'darwin' ? '/Library/Application Support/ClaudeCode' : platform === 'linux' ? '/etc/claude-code' : null,
  };
}

/** Скрипт оболочки входа; тот же, что закреплён в правилах `process` манифеста. */
export const CLAUDE_SCRIPT = 'exec claude "$@"';
/** Токены без привязки к хосту - те же, что снимает сбор доступов для хостов (`HOST_AGNOSTIC_TOKEN_ENV` ai-cyborg); тест сверяет с перечнем `managed-env`. */
const HOST_AGNOSTIC_TOKEN_ENV = ['GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN'];
/**
 * `plugin marketplace add` идёт по адресу, названному человеком или хабом, на любой хост: такие токены ему не передаются. Снимает их сама оболочка:
 * пустого `env` вызова мало, профиль входа может экспортировать переменную заново.
 */
export const CLAUDE_ADD_SCRIPT = `unset ${HOST_AGNOSTIC_TOKEN_ENV.join(' ')}; ${CLAUDE_SCRIPT}`;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_UNREAD_NAMED = 3;

/**
 * Запуск claude через login-шелл, как у сессий: из меню приложений Electron стартует без ~/.local/bin в PATH.
 * `env` - то, что правила `process` манифеста позволяют передать сверх базы шлюза (`NO_COLOR`, `CLAUDE_CONFIG_DIR`).
 */
export function createClaudeRunner(proc: NonNullable<PluginOs['process']>, env: () => Promise<Record<string, string>>): ClaudeRunner {
  return async (args, cwd, timeoutMs) => {
    try {
      const script = args.slice(0, 3).join(' ') === 'plugin marketplace add' ? CLAUDE_ADD_SCRIPT : CLAUDE_SCRIPT;
      const result = await proc.run('$SHELL', ['-lc', script, 'cyborg', ...args], { cwd, env: await env(), timeoutMs, maxOutputBytes: MAX_OUTPUT_BYTES });
      return {
        code: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
        missing: result.code === 127,
        // Шлюз останавливает программу сигналом по сроку или по пределу вывода; второе помечено `truncated`.
        timedOut: result.signal !== null && !result.truncated,
      };
    } catch (error) {
      // Нет оболочки или каталога, каталог вне прав: причину показывает вызывающий.
      return { code: null, stdout: '', stderr: error instanceof Error ? error.message : String(error), missing: false, timedOut: false };
    }
  };
}

interface ApprovalRules {
  enabled: string[];
  disabled: string[];
  all: boolean;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Вывод `--json`: login-шелл мог напечатать лишнее до данных, поэтому разбор идёт и с первой строки, начинающейся с `[` либо `{`. */
export function parseJsonOutput(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    const at = text.search(/^[[{]/m);
    if (at < 0) throw new Error('вывод не JSON');
    return parseJson(text.slice(at), 'вывод не JSON');
  }
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const canonical = (fs: ReadFs, dir: string): Promise<string> => fs.realpath(dir).catch(() => dir);

const idParts = (id: string): { name: string; marketplace: string } => {
  const at = id.lastIndexOf('@');
  return at > 0 ? { name: id.slice(0, at), marketplace: id.slice(at + 1) } : { name: id, marketplace: '' };
};

const SCOPES: readonly string[] = ['user', 'project', 'local', 'managed', 'session', 'synced'];

interface RawPlugin {
  id: string;
  version: string;
  scope: Scope;
  enabled: boolean;
  installPath: string | null;
  projectPath: string | null;
  mcpServers: unknown;
  errors: string[];
}

function rawPlugins(value: unknown): RawPlugin[] {
  if (!Array.isArray(value)) throw new Error('ответ не список');
  const out: RawPlugin[] = [];
  for (const item of value) {
    if (!isObject(item) || typeof item.id !== 'string' || typeof item.scope !== 'string' || !SCOPES.includes(item.scope)) continue;
    out.push({
      id: item.id,
      version: typeof item.version === 'string' ? item.version : '',
      scope: item.scope as Scope,
      enabled: item.enabled === true,
      installPath: typeof item.installPath === 'string' ? item.installPath : null,
      projectPath: typeof item.projectPath === 'string' ? item.projectPath : null,
      mcpServers: item.mcpServers,
      errors: Array.isArray(item.errors) ? item.errors.map((e) => (isObject(e) && typeof e.message === 'string' ? e.message : String(e))).slice(0, 5) : [],
    });
  }
  return out;
}

async function runJson(env: ExtensionsEnv, args: string[], cwd: string): Promise<unknown> {
  const result = await env.run(args, cwd, LIST_TIMEOUT_MS);
  if (result.missing) throw new Error('claude не найден в PATH');
  if (result.timedOut) throw new Error('claude не ответил за 30 с');
  if (result.code !== 0) throw new Error(result.stderr.trim().split('\n')[0] || `claude завершился с кодом ${result.code}`);
  return parseJsonOutput(result.stdout);
}

/** Плагины: общий список (настройки пользователя) и список из каталога каждого репозитория, где видно, что включено именно там. */
async function loadPlugins(env: ExtensionsEnv, dirs: string[], claude: ClaudeInfo): Promise<{ plugins: InstalledPlugin[]; mcp: McpServer[] }> {
  const canon = new Map(await Promise.all(dirs.map(async (dir) => [await canonical(env.fs, dir), dir] as const)));
  const lists = await mapLimit([env.neutralDir, ...dirs], PLUGIN_LIST_PARALLEL, async (cwd) => {
    try {
      return rawPlugins(await runJson(env, ['plugin', 'list', '--json'], cwd));
    } catch (error) {
      return error as Error;
    }
  });
  const failed = lists.find((l): l is Error => l instanceof Error);
  if (failed) claude.problem = `Список плагинов не получен: ${reason(failed)}`;
  const byKey = new Map<string, InstalledPlugin>();
  const mcp = new Map<string, McpServer>();
  for (const [index, list] of lists.entries()) {
    if (list instanceof Error) continue;
    const cwd = index === 0 ? null : (dirs[index - 1] as string);
    for (const entry of list) {
      const project = entry.scope === 'project' || entry.scope === 'local';
      const dir = project && entry.projectPath ? canon.get(await canonical(env.fs, entry.projectPath)) : undefined;
      if (project && !dir) continue;
      const key = `${entry.id}|${entry.scope}|${dir ?? ''}`;
      let plugin = byKey.get(key);
      if (!plugin) {
        const parts = idParts(entry.id);
        plugin = {
          id: entry.id,
          ...parts,
          version: entry.version,
          scope: entry.scope,
          ...(dir ? { dir } : {}),
          enabledGlobal: false,
          enabledIn: {},
          components: [],
          mcp: [],
          errors: entry.errors,
        };
        byKey.set(key, plugin);
        if (entry.installPath) plugin.components = await readComponents(env.fs, entry.installPath).catch(() => [] as Component[]);
      }
      // Серверы плагина Claude Code называет только в списке, снятом там, где плагин включён.
      for (const server of mcpServersOf(entry.mcpServers, { scope: 'plugin', plugin: entry.id })) {
        if (!plugin.mcp.includes(server.name)) plugin.mcp.push(server.name);
        mcp.set(`${entry.id}|${server.name}`, server);
      }
      if (cwd === null) plugin.enabledGlobal = entry.enabled;
      else plugin.enabledIn[cwd] = entry.enabled;
    }
  }
  return { plugins: [...byKey.values()], mcp: [...mcp.values()] };
}

/** Что не прочитано: причины по строке, отдельно - файлы, чтение которых закрыто (права плагина или защита приложения). */
interface Problems {
  lines: string[];
  denied: Set<string>;
}

async function safe<T>(label: string, problems: Problems, fallback: T, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (codeOf(error) === 'PermissionDenied') problems.denied.add(label);
    else problems.lines.push(`${label}: ${reason(error)}`);
    return fallback;
  }
}

/**
 * Чтения, которые записывают отказ по правам: сканирование такой путь пропускает (ссылка из `skills` наружу), а человеку он называется.
 * Саму границу это не меняет: читает тот же шлюз.
 */
function notingDenied(fs: ReadFs, denied: Set<string>): ReadFs {
  const note = <T>(file: string, work: Promise<T>): Promise<T> =>
    work.catch((error: unknown) => {
      if (codeOf(error) === 'PermissionDenied') denied.add(file);
      throw error;
    });
  return {
    stat: (file) => note(file, fs.stat(file)),
    list: (dir) => note(dir, fs.list(dir)),
    readText: (file) => note(file, fs.readText(file)),
    readSlice: (file, offset, maxBytes) => note(file, fs.readSlice(file, offset, maxBytes)),
    realpath: (file) => fs.realpath(file),
  };
}

/** Строка состояния о непрочитанном: путей немного, у своих настроек их бывают десятки. */
function unreadLine(denied: ReadonlySet<string>, home: string): string {
  const paths = [...denied].sort().map((p) => (p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p));
  const rest = paths.length - MAX_UNREAD_NAMED;
  return `Не прочитано, ссылка наружу или нет прав: ${paths.slice(0, MAX_UNREAD_NAMED).join(', ')}${rest > 0 ? ` и ещё ${String(rest)}` : ''}`;
}

async function standaloneIn(fs: ReadFs, root: string, scope: Scope, dir?: string): Promise<StandaloneComponent[]> {
  return (await readComponents(fs, root)).map((c) => ({ ...c, scope, ...(dir ? { dir } : {}) }));
}

/** Магазины: подключённые (по списку Claude Code) и названные в настройках репозиториев, но не подключённые. */
async function loadMarketplaces(env: ExtensionsEnv, declared: Map<string, { source: string; by: string[] }>, problems: Problems): Promise<Marketplace[]> {
  const listed = await safe('Список магазинов', problems, [] as unknown[], async () => {
    const value = await runJson(env, ['plugin', 'marketplace', 'list', '--json'], env.neutralDir);
    if (!Array.isArray(value)) throw new Error('ответ не список');
    return value;
  });
  const known = await safe('known_marketplaces.json', problems, null as unknown, () => readJson(env.fs, join(env.configDir, 'plugins', 'known_marketplaces.json')));
  const updated = (name: string): string | undefined => {
    const entry = isObject(known) ? known[name] : undefined;
    return isObject(entry) && typeof entry.lastUpdated === 'string' ? entry.lastUpdated : undefined;
  };
  const result: Marketplace[] = [];
  const seen = new Set<string>();
  for (const item of listed) {
    if (!isObject(item) || typeof item.name !== 'string') continue;
    seen.add(item.name);
    const market: Marketplace = {
      name: item.name,
      source: describeSource(item),
      ...(updated(item.name) ? { updated: updated(item.name) as string } : {}),
      known: true,
      declaredBy: declared.get(item.name)?.by ?? [],
      plugins: [],
    };
    result.push(market);
    if (typeof item.installLocation !== 'string') {
      market.problem = 'Каталог магазина хранится на claude.ai, состав не читается';
      continue;
    }
    try {
      const catalog = await readCatalog(env.fs, item.installLocation);
      market.truncated = catalog.truncated;
      market.plugins = await mapLimit(catalog.plugins, 16, async (plugin) => ({
        name: plugin.name,
        description: plugin.description,
        ...(plugin.version ? { version: plugin.version } : {}),
        ...(plugin.category ? { category: plugin.category } : {}),
        remote: plugin.folder === null,
        components: plugin.folder === null ? null : await readComponents(env.fs, plugin.folder),
      }));
    } catch (error) {
      market.problem = `Состав не прочитан: ${reason(error)}`;
    }
  }
  for (const [name, info] of declared) {
    if (!seen.has(name)) result.push({ name, source: info.source, known: false, declaredBy: info.by, plugins: [] });
  }
  return result;
}

/** Всё, что видно окну «Расширения» по каталогам dirs (репозитории проекта и рабочий каталог сессии). */
export async function loadExtensions(dirs: string[], env: ExtensionsEnv): Promise<ExtensionsReply> {
  const problems: Problems = { lines: [], denied: new Set() };
  const claude: ClaudeInfo = {};
  const version = await env.run(['--version'], env.neutralDir, 10_000);
  const found = /^\d+\.\d+\.\d+\S*/.exec(version.stdout.trim())?.[0];
  if (version.missing) claude.problem = 'claude не найден в PATH: список плагинов и магазинов недоступен';
  else if (found) claude.version = found;

  const settingsFiles = new Map<string, SettingsFile>();
  const readSettingsOf = async (file: string): Promise<SettingsFile | null> => {
    const parsed = await safe(basename(dirname(file)) + '/' + basename(file), problems, null as SettingsFile | null, () => readSettings(env.fs, file));
    if (parsed) settingsFiles.set(file, parsed);
    return parsed;
  };
  const userSettings = join(env.configDir, 'settings.json');
  const managedSettings = env.managedDir ? join(env.managedDir, 'managed-settings.json') : null;
  const files = [userSettings, ...(managedSettings ? [managedSettings] : []), ...dirs.flatMap((dir) => [join(dir, '.claude', 'settings.json'), join(dir, '.claude', 'settings.local.json')])];
  await Promise.all(files.map(readSettingsOf));

  const declared = new Map<string, { source: string; by: string[] }>();
  for (const dir of dirs) {
    for (const name of ['settings.json', 'settings.local.json']) {
      for (const market of settingsFiles.get(join(dir, '.claude', name))?.declaredMarketplaces ?? []) {
        const entry = declared.get(market.name) ?? { source: market.source, by: [] };
        if (!entry.by.includes(dir)) entry.by.push(dir);
        declared.set(market.name, entry);
      }
    }
  }

  const claudeJson = await safe('.claude.json', problems, { mcpServers: undefined, projects: new Map() } as ClaudeJson, () => readClaudeJson(env.fs, env.claudeJson));

  const unread = new Set<string>();
  const scan = notingDenied(env.fs, unread);

  const [pluginsResult, marketplaces, standalone] = await Promise.all([
    version.missing ? Promise.resolve({ plugins: [] as InstalledPlugin[], mcp: [] as McpServer[] }) : loadPlugins(env, dirs, claude),
    version.missing ? Promise.resolve([] as Marketplace[]) : loadMarketplaces(env, declared, problems),
    (async () => {
      const found: StandaloneComponent[] = [];
      found.push(...(await standaloneIn(scan, env.configDir, 'user')));
      found.push(...(await readSyncedSkills(scan, join(env.configDir, 'skills'))).map((c) => ({ ...c, scope: 'synced' as const })));
      for (const dir of dirs) found.push(...(await standaloneIn(scan, join(dir, '.claude'), 'project', dir)));
      return found;
    })().catch((error) => {
      problems.lines.push(`Скиллы: ${reason(error)}`);
      return [] as StandaloneComponent[];
    }),
  ]);

  // Серверы MCP: пользователь, репозитории (личные и .mcp.json), организация; серверы плагинов пришли со списком плагинов.
  const mcp: McpServer[] = [...mcpServersOf(claudeJson.mcpServers, { scope: 'user' })];
  const rulesOf = (settings?: SettingsFile): ApprovalRules => ({ enabled: settings?.enabledMcp ?? [], disabled: settings?.disabledMcp ?? [], all: settings?.enableAllMcp ?? false });
  /** Одобрения серверов `.mcp.json`: запись Claude Code о проекте и все файлы настроек, которые их хранят. */
  const approvals = (dir: string, project?: { enabled: string[]; disabled: string[] }): ApprovalRules => {
    const files = [userSettings, managedSettings, join(dir, '.claude', 'settings.json'), join(dir, '.claude', 'settings.local.json')];
    const rules = [{ enabled: project?.enabled ?? [], disabled: project?.disabled ?? [], all: false }, ...files.map((f) => rulesOf(f ? settingsFiles.get(f) : undefined))];
    return { enabled: rules.flatMap((r) => r.enabled), disabled: rules.flatMap((r) => r.disabled), all: rules.some((r) => r.all) };
  };
  for (const dir of dirs) {
    const project = claudeJson.projects.get(dir) ?? claudeJson.projects.get(await canonical(env.fs, dir));
    mcp.push(...mcpServersOf(project?.mcpServers, { scope: 'local', dir }));
    const projectFile = await safe(`${basename(dir)}/.mcp.json`, problems, null as unknown, () => readJson(env.fs, join(dir, '.mcp.json')));
    if (isObject(projectFile)) {
      const rule = approvals(dir, project);
      mcp.push(...mcpServersOf(projectFile.mcpServers, { scope: 'project', dir }, (name) => approvalOf(name, rule.enabled, rule.disabled, rule.all)));
    }
  }
  if (env.managedDir) {
    const managedDir = env.managedDir;
    const managed = await safe('managed-mcp.json', problems, null as unknown, () => readJson(env.fs, join(managedDir, 'managed-mcp.json')));
    if (isObject(managed)) mcp.push(...mcpServersOf(managed.mcpServers, { scope: 'managed' }));
  }
  mcp.push(...pluginsResult.mcp);

  const lines = [
    ...(problems.denied.size ? [`Чтение закрыто приложением или правами плагина: ${[...problems.denied].join(', ')}`] : []),
    ...(unread.size ? [unreadLine(unread, env.home)] : []),
    ...problems.lines,
  ];
  return { claude, marketplaces, plugins: pluginsResult.plugins, standalone, mcp, problems: lines.slice(0, 20) };
}

// ---------- проверка связи ----------

const ANSI = /\u001b\[[0-9;]*m/g;

function healthOf(status: string): { health: McpHealth; detail?: string } {
  if (status.startsWith('✔')) return { health: 'connected' };
  if (status.startsWith('!')) return { health: 'needs-auth' };
  if (status.startsWith('⏸')) return { health: 'pending' };
  if (status.startsWith('✘')) {
    const detail = status.replace(/^✘\s*Failed to connect\s*[—-]?\s*/, '').trim();
    return { health: 'failed', ...(detail ? { detail: detail.slice(0, 200) } : {}) };
  }
  return { health: 'unknown' };
}

/** Текстовый вывод `claude mcp list`: `имя: цель - состояние`. У команды нет --json. */
export function parseMcpList(text: string): ProbeEntry[] {
  const out: ProbeEntry[] = [];
  for (const line of text.replace(ANSI, '').split(/\r?\n/)) {
    const match = /^(.+?): .* - ((?:✔|!|✘|⏸).*)$/.exec(line.trim());
    if (match) out.push({ name: (match[1] as string).slice(0, MAX_NAME_LENGTH), ...healthOf(match[2] as string) });
  }
  return out;
}

/** `claude mcp list` в каталоге: запускает программы серверов и ходит по сети, поэтому вызывается только по просьбе человека. */
export async function probeMcp(dir: string, run: ClaudeRunner): Promise<ProbeReply> {
  const result = await run(['mcp', 'list'], dir, PROBE_TIMEOUT_MS);
  if (result.missing) return { entries: [], error: 'claude не найден в PATH' };
  if (result.timedOut) return { entries: [], error: 'Проверка не закончилась за 90 с' };
  const entries = parseMcpList(result.stdout);
  if (!entries.length && result.code !== 0) return { entries, error: result.stderr.trim().split('\n')[0] || `claude завершился с кодом ${result.code}` };
  return { entries };
}
