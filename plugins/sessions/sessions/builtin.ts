// Встроенные плагины Claude Code, которые `sessions` подключает к своим сессиям (ai-cyborg: src/main/builtin-plugins.ts): ядро `cyborg` и моды из `assets/mods/`.
// Выключенные человеком лежат в данных плагина; включённые сессия получает ключом --plugin-dir, настройки Claude Code не трогаются. Нет файла или он повреждён - всё включено.

import type { PluginOs } from '@cyborg-harness/contracts';
import { ASSETS } from './assets.generated.ts';

/** Ядро: скилл параллельных сессий; повод делегировать в промпте ссылается на него и без него сессии не даётся. */
export const CORE_PLUGIN = 'cyborg';
export const UNKNOWN_BUILTIN = 'Такого встроенного плагина нет';

export interface BuiltinHook {
  readonly kind: 'hook' | 'mod';
  readonly name: string;
}

/** Строка окна «Расширения»: та же форма, что в ai-cyborg. */
export interface BuiltinPlugin {
  readonly name: string;
  readonly description: string;
  readonly version?: string;
  readonly enabled: boolean;
  readonly core: boolean;
  readonly components: readonly { kind: 'skill' | 'command' | 'agent'; name: string; description: string }[];
  readonly hooks: readonly BuiltinHook[];
}

const SCRIPT = /[\w.-]+\.(?:sh|js|mjs|cjs|ts|py)\b/g;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const basename = (file: string): string => file.slice(file.lastIndexOf('/') + 1);

function parse(text: string | undefined): unknown {
  try {
    return JSON.parse(text ?? '') as unknown;
  } catch {
    return null;
  }
}

/** Хуки и моды из hooks/hooks.json: событие со скриптами классического хука, файл модуля мода. */
export function hooksOf(config: unknown): BuiltinHook[] {
  if (!isObject(config)) return [];
  const out: BuiltinHook[] = [];
  for (const [event, groups] of Object.entries(isObject(config.hooks) ? config.hooks : {})) {
    const scripts = new Set<string>();
    for (const group of Array.isArray(groups) ? (groups as unknown[]) : []) {
      for (const hook of isObject(group) && Array.isArray(group.hooks) ? (group.hooks as unknown[]) : []) {
        if (isObject(hook) && typeof hook.command === 'string') for (const m of hook.command.match(SCRIPT) ?? []) scripts.add(basename(m));
      }
    }
    out.push({ kind: 'hook', name: scripts.size ? `${event} · ${[...scripts].join(', ')}` : event });
  }
  for (const mod of Array.isArray(config.modules) ? (config.modules as unknown[]) : []) if (typeof mod === 'string') out.push({ kind: 'mod', name: basename(mod) });
  return out;
}

/** Значение поля `name:` или `description:` из шапки SKILL.md (в одну строку). */
const header = (text: string, key: string): string => new RegExp(`^${key}:[ \\t]*(.*)$`, 'm').exec(text.split(/^---[ \t]*$/m)[1] ?? '')?.[1]?.trim().replace(/^(["'])(.*)\1$/, '$2') ?? '';

/** Плагины внутри ресурсов: имя и префикс пути (`''` у ядра, `mods/<имя>/` у мода). Ядро первым, остальные по алфавиту. */
export function builtinRoots(assets: Readonly<Record<string, string>>): { name: string; prefix: string }[] {
  const mods = Object.keys(assets)
    .map((file) => /^mods\/([a-z0-9][a-z0-9-]{0,63})\/\.claude-plugin\/plugin\.json$/.exec(file)?.[1])
    .filter((name): name is string => name !== undefined)
    .sort();
  return [...(assets['.claude-plugin/plugin.json'] === undefined ? [] : [{ name: CORE_PLUGIN, prefix: '' }]), ...mods.map((name) => ({ name, prefix: `mods/${name}/` }))];
}

export function describeBuiltin(assets: Readonly<Record<string, string>>, name: string, prefix: string, enabled: boolean): BuiltinPlugin {
  const manifest = parse(assets[`${prefix}.claude-plugin/plugin.json`]);
  const m = isObject(manifest) ? manifest : {};
  const components = Object.entries(assets).flatMap(([file, text]) => {
    const skill = file.startsWith(`${prefix}skills/`) ? /^([^/]+)\/SKILL\.md$/.exec(file.slice(prefix.length + 'skills/'.length))?.[1] : undefined;
    return skill === undefined ? [] : [{ kind: 'skill' as const, name: header(text, 'name') || skill, description: header(text, 'description') }];
  });
  return {
    name,
    description: typeof m.description === 'string' ? m.description : '',
    ...(typeof m.version === 'string' && { version: m.version }),
    enabled,
    core: name === CORE_PLUGIN,
    components,
    hooks: hooksOf(parse(assets[`${prefix}hooks/hooks.json`])),
  };
}

export function builtinPlugins(os: Pick<PluginOs, 'fs' | 'paths'>, assets: Readonly<Record<string, string>> = ASSETS) {
  const file = `${os.paths.data}/builtin-plugins.json`;
  const roots = builtinRoots(assets);
  const disabled = async (): Promise<string[]> => {
    const raw = parse(await os.fs.readText(file).catch(() => undefined));
    return isObject(raw) && Array.isArray(raw.disabled) ? (raw.disabled as unknown[]).filter((v): v is string => typeof v === 'string') : [];
  };
  const list = async (): Promise<BuiltinPlugin[]> => {
    const off = await disabled();
    return roots.map(({ name, prefix }) => describeBuiltin(assets, name, prefix, !off.includes(name)));
  };
  return {
    list,
    disabled,
    /** Включение или выключение для новых сессий; неизвестное имя - исключение с причиной для человека. */
    async set(name: unknown, enabled: unknown): Promise<BuiltinPlugin[]> {
      if (typeof enabled !== 'boolean' || !roots.some((r) => r.name === name)) throw new Error(UNKNOWN_BUILTIN);
      const off = (await disabled()).filter((n) => n !== name);
      if (!enabled) off.push(name as string);
      await os.fs.mkdir(os.paths.data);
      await os.fs.writeText(file, JSON.stringify({ disabled: off }));
      return list();
    },
  };
}
