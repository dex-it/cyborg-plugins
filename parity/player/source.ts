// Перевод записи ai-cyborg (`source.json`: каналы IPC, вызовы программ, пробы окна) в поля наблюдения этого репозитория. Это источник эталона у записей с
// `baseline: "ai-cyborg"`: тест parity/test сверяет expect.json и cli.json с переводом, поэтому эталон нельзя подогнать под сборку незаметно.

import type { ClaudeLaunch } from './world.ts';

export interface Source {
  id: string;
  title: string;
  about: string;
  kind: 'recorded' | 'expected';
  baseline: string;
  expect?: {
    contracts?: Record<string, { args?: unknown[]; result?: unknown; id?: number; data?: string }[]>;
    programs?: Record<string, string[]>;
    probes?: Record<string, unknown>;
  };
}

export interface FromSource {
  claude: Record<string, ClaudeLaunch>;
  input: Record<string, string>;
  events: Record<string, Record<string, string[]>>;
  cli: { gh: string[]; jira: string[]; plugin?: string[] };
  opened: string[];
  notifications: string[];
  /** Каналы окна расширений и кнопок модели: аргументы и ответы по порядку; поля нет, если их не было. */
  channels?: Record<string, unknown[]>;
  /** Пробы окна, кроме обрезанных записью (длинная строка - начало и сумма). */
  views: Record<string, unknown>;
}

const SUGGEST_END = 'В тексте ответа комментарий не упоминай.';
/** Каналы, у которых сверяются сами данные: вызовы окна (аргументы и ответ) и толчки окну (первый аргумент). */
export const INVOKED = ['extensions:load', 'extensions:usage', 'extensions:act', 'hubs:list', 'hubs:change', 'hubs:fetch'];
const PUSHED = ['menu:extensions', 'session:suggest'];
const truncated = (value: unknown): boolean => JSON.stringify(value).includes('…[');
// Невидимые метки направления письма из окна ai-cyborg (подпись дерева с путём) строкой вида не являются.
const visible = (value: unknown): unknown => (typeof value === 'string' ? value.replaceAll('\u200e', '') : value);

export function fromSource(source: Source): FromSource {
  const contracts = source.expect?.contracts ?? {};
  const programs = source.expect?.programs ?? {};
  const calls = (key: string) => contracts[key] ?? [];
  const out: FromSource = { claude: {}, input: {}, events: {}, cli: { gh: programs.gh ?? [], jira: programs.jira ?? [] }, opened: [], notifications: [], views: {} };

  const launches = [...calls('invoke session:create'), ...calls('invoke session:resume')];
  launches.forEach((call, i) => {
    const head = programs.claude?.[i] ?? '';
    const tail = programs.claudeTail?.[i] ?? '';
    const end = tail.lastIndexOf(SUGGEST_END);
    out.claude[`CC${String(call.result)}`] = {
      resume: /--resume (\S+)/.exec(head)?.[1] ?? null,
      start: end < 0 ? null : tail.slice(end + SUGGEST_END.length).trim() || null,
      addDirs: (call.args?.[1] as string[] | undefined) ?? [],
      isolation: head.includes('В этих репозиториях параллельно работают другие сессии.'),
      suggest: end >= 0,
    };
  });

  for (const entry of calls('send session:input')) out.input[`CC${String(entry.id)}`] = entry.data ?? '';

  const event = (id: unknown, type: string, line: string): void => void ((out.events[`CC${String(id)}`] ??= {})[type] ??= []).push(line);
  const payloads = (key: string) => calls(key).map((e) => (e.args?.[0] ?? {}) as { id?: number; event?: string; tool?: string; cwd?: string; reason?: string });
  // Канал `session:activity` ai-cyborg несёт каждый хук; событие `activity` контракта - только инструмент: начало сессии, запрос разрешения и конец хода ею не являются.
  for (const p of payloads('event session:activity')) if (!['SessionStart', 'Notification', 'Stop'].includes(p.event ?? '')) event(p.id, 'activity', ['activity', p.tool].filter(Boolean).join(' '));
  for (const p of payloads('event session:cwd')) event(p.id, 'cwd', p.cwd ?? '');
  for (const p of payloads('event session:waiting')) event(p.id, 'waiting', p.reason ?? '');

  for (const c of calls('invoke url:open')) out.opened.push(`url ${String(c.args?.[0])}`);
  for (const c of calls('invoke path:open')) out.opened.push(`path ${String(c.args?.[0])}`);
  for (const c of calls('os Notification.show')) {
    const n = c.args?.[0] as { title: string; body: string };
    out.notifications.push(`show «${n.title}» «${n.body}»`);
  }
  for (const _ of calls('os Notification.close')) out.notifications.push('close');

  for (const [name, value] of Object.entries(source.expect?.probes ?? {})) if (!truncated(value)) out.views[name] = visible(value);
  if (programs.plugin) out.cli.plugin = programs.plugin;
  const channels: Record<string, unknown[]> = {};
  for (const channel of INVOKED) if (contracts[`invoke ${channel}`]) channels[channel] = calls(`invoke ${channel}`).map((c) => ({ args: c.args, result: c.result }));
  for (const channel of PUSHED) if (contracts[`event ${channel}`]) channels[channel] = calls(`event ${channel}`).map((c) => c.args?.[0]);
  if (Object.keys(channels).length > 0) out.channels = channels;
  return out;
}
