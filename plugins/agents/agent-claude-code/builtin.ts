// Встроенный мод Claude Code, который плагин подключает к своим сессиям (ai-cyborg: src/main/builtin-plugins.ts).
// Включённость лежит в данных плагина; включённый сессия получает ключом --plugin-dir, настройки Claude Code не трогаются.
import type { PluginOs } from '@cyborg-harness/contracts';
import { ASSETS, installAssets } from './assets.generated.ts';

export const LIMITS_MOD = 'cyborg-limits';

export interface BuiltinHook {
  readonly kind: 'hook' | 'mod';
  readonly name: string;
}

/** Строка окна «Расширения» (T-39): та же форма, что в ai-cyborg. */
export interface BuiltinPlugin {
  readonly name: string;
  readonly description: string;
  readonly version?: string;
  readonly enabled: boolean;
  readonly core: boolean;
  readonly components: readonly never[];
  readonly hooks: readonly BuiltinHook[];
}

export const UNKNOWN_BUILTIN = 'Такого встроенного плагина нет';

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

export function builtinPlugins(os: Pick<PluginOs, 'fs' | 'paths'>) {
  const file = `${os.paths.data}/builtin-plugins.json`;
  // Нет файла или он повреждён - всё включено.
  const disabled = async (): Promise<string[]> => {
    const raw = parse(await os.fs.readText(file).catch(() => undefined));
    return isObject(raw) && Array.isArray(raw.disabled) ? (raw.disabled as unknown[]).filter((v): v is string => typeof v === 'string') : [];
  };
  const list = async (): Promise<BuiltinPlugin[]> => {
    const manifest = parse(ASSETS['.claude-plugin/plugin.json']);
    const m = isObject(manifest) ? manifest : {};
    return [
      {
        name: LIMITS_MOD,
        description: typeof m.description === 'string' ? m.description : '',
        ...(typeof m.version === 'string' && { version: m.version }),
        enabled: !(await disabled()).includes(LIMITS_MOD),
        core: false,
        components: [],
        hooks: hooksOf(parse(ASSETS['hooks/hooks.json'])),
      },
    ];
  };
  return {
    list,
    /** Каталоги включённых для --plugin-dir; ресурсы кладутся в данные плагина перед первой сессией. */
    dirs: async (): Promise<string[]> => ((await disabled()).includes(LIMITS_MOD) ? [] : [await installAssets(os)]),
    /** Включение или выключение для новых сессий; неизвестное имя - исключение с причиной для человека. */
    async set(name: unknown, enabled: unknown): Promise<BuiltinPlugin[]> {
      if (name !== LIMITS_MOD || typeof enabled !== 'boolean') throw new Error(UNKNOWN_BUILTIN);
      const off = (await disabled()).filter((n) => n !== name);
      if (!enabled) off.push(name);
      await os.fs.writeText(file, JSON.stringify({ disabled: off }));
      return list();
    },
  };
}
