// Сгенерировано: npm run embed-assets. Не править руками: правьте файлы в assets/ и запустите команду снова.
// Ресурсы плагина вшиты в index.mjs; installAssets кладёт их в каталог данных плагина (docs/guide/authors/assets.md).
import type { PluginOs } from '@cyborg-harness/contracts';

/** Ресурсы: путь внутри assets/ (без .txt у исходных расширений) -> текст. */
export const ASSETS: Readonly<Record<string, string>> = {
  ".claude-plugin/plugin.json": "{\n  \"name\": \"cyborg-limits\",\n  \"description\": \"Лимиты подписки (5 часов, неделя) и заполнение контекста справа в строке режима под промптом.\",\n  \"version\": \"0.1.0\",\n  \"types\": \"./types/index.d.ts\"\n}\n",
  "hooks/hooks.json": "{\n  \"modules\": [\n    \"./limits-footer.tsx\"\n  ]\n}\n",
  "hooks/limits-footer.tsx": "import { atom, read, update } from 'claude-code'\nimport type { Register, SessionRateLimit, SessionContextUsage } from 'claude-code'\n\nimport type { LimitsReading } from '../types'\n\n// Окна лимитов подписки и заполнение контекста справа в строке режима под промптом, рядом с режимом разрешений.\nconst reading = atom({ plugin: 'cyborg-limits', key: 'limitsReading' } as const, null)\nconst now = atom({ plugin: 'cyborg-limits', key: 'limitsNow' } as const, 0)\n\nconst LABEL: Record<string, string> = { five_hour: '5ч', seven_day: 'нед', spend_limit: 'спенд' }\nconst ORDER = ['five_hour', 'seven_day', 'spend_limit']\n\nconst toReading = (rateLimits: SessionRateLimit[], context: SessionContextUsage): LimitsReading => ({\n  windows: [...rateLimits]\n    .sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind))\n    .map((w) => ({ kind: w.kind, percent: w.percentUsed, resetsAt: w.resetsAt })),\n  context: context.percent,\n})\n\nconst bar = (p: number) => {\n  const n = Math.max(0, Math.min(5, Math.round(p / 20)))\n  return '▰'.repeat(n) + '▱'.repeat(5 - n)\n}\n\nconst tone = (p: number) => (p >= 90 ? 'error' : p >= 70 ? 'warning' : 'success')\n\nconst left = (resetsAt: string | undefined, at: number) => {\n  if (!resetsAt) return ''\n  const s = Math.floor((Date.parse(resetsAt) - at) / 1000)\n  if (Number.isNaN(s)) return ''\n  if (s <= 0) return 'сейчас'\n  if (s < 3600) return `${Math.floor(s / 60)}м`\n  if (s < 86400) return `${Math.floor(s / 3600)}ч${Math.floor((s % 3600) / 60)}м`\n  return `${Math.floor(s / 86400)}д${Math.floor((s % 86400) / 3600)}ч`\n}\n\nexport const register: Register = (on) => {\n  on('session.start', async ($, e, next) => {\n    const usage = await $.session.usage()\n    await update($, reading, () => toReading(usage.rateLimits, usage.context))\n    await update($, now, () => Date.now())\n    $.clock.every(60_000, () => void update($, now, () => Date.now()))\n    return next(e)\n  })\n\n  on('session.measure', async ($, e, next) => {\n    await update($, reading, () => toReading(e.rateLimits, e.context))\n    await update($, now, () => Date.now())\n    return next(e)\n  })\n\n  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {\n    const r = await read($, reading)\n    if (!r || (!r.windows.length && r.context === undefined)) return next(e)\n    const at = (await read($, now)) || Date.now()\n    const { Box, Text } = $.ui.resolve(e)\n    const parts = r.windows.map((w) => {\n      const p = Math.floor(w.percent)\n      const t = left(w.resetsAt, at)\n      return (\n        <Text key={w.kind}>\n          <Text dimColor>{(LABEL[w.kind] ?? w.kind) + ' '}</Text>\n          <Text color={tone(p)}>{bar(p)} {p}%</Text>\n          {t ? <Text dimColor>{' ↻ ' + t}</Text> : null}\n        </Text>\n      )\n    })\n    if (r.context !== undefined) parts.push(<Text key=\"ctx\" dimColor>ctx {Math.floor(r.context)}%</Text>)\n    const modes = e.props.modes.length ? <Text dimColor>{e.props.modes.join(' & ') + '  │  '}</Text> : null\n    return (\n      <Box>\n        {modes}\n        {parts.flatMap((p, i) => (i ? [<Text key={'s' + i} dimColor>{'  │  '}</Text>, p] : [p]))}\n      </Box>\n    )\n  })\n}\n",
  "tests/limits-footer.test.tsx": "import { test, expect } from 'claude-code/testing'\n\ntest('лимиты рисуются в строке режима', async ($, on) => {\n  on('session.measure', (_, e) => ({ changed: e.changed }))\n  on('ui.render', ($, e) => {\n    const { Text } = $.ui.resolve(e)\n    return <Text>engine</Text>\n  })\n  await $.session.measure({\n    rateLimits: [\n      { kind: 'seven_day', percentUsed: 92 },\n      { kind: 'five_hour', percentUsed: 31.4, resetsAt: new Date(Date.now() + 1_860_000).toISOString() },\n    ],\n    context: { window: 200000, percent: 11 },\n    changed: ['rateLimits', 'context'],\n  })\n  const ui = await $.ui.mount({ plugin: 'cyborg-limits', surface: 'terminal', component: 'SessionMode', props: { modes: ['focus'] } })\n  for (const re of [/5ч/, /31%/, /нед/, /92%/, /ctx 11%/, /focus/, /↻ 3\\dм/]) expect(await ui.find({ type: 'Text', text: re })).toBeDefined()\n  await ui.unmount()\n})\n\ntest('без данных строка остаётся как у движка', async ($, on) => {\n  on('ui.render', ($, e) => {\n    const { Text } = $.ui.resolve(e)\n    return <Text>engine</Text>\n  })\n  const ui = await $.ui.mount({ plugin: 'cyborg-limits', surface: 'terminal', component: 'SessionMode', props: { modes: [] } })\n  expect((await ui.find({ type: 'Text' }))?.text).toBe('engine')\n  await ui.unmount()\n})\n",
  "types/index.d.ts": "export type LimitsWindow = { kind: string; percent: number; resetsAt?: string }\nexport type LimitsReading = { windows: LimitsWindow[]; context?: number }\n\ndeclare module 'claude-code' {\n  interface PluginState {\n    'cyborg-limits': { limitsReading: LimitsReading | null; limitsNow: number }\n  }\n}\n",
};

/** Первые 16 знаков sha256 содержимого: изменился ресурс - новый каталог установки, старый не переписывается. */
export const ASSET_VERSION = "1c1a612db7a7830c";

/**
 * Кладёт ресурсы в `<данные плагина>/assets/<версия>/` и возвращает этот каталог; уже установленную версию не трогает.
 * Файлы без бита исполнения: скрипты вызываются как `bash "$каталог/hooks/x.sh"`.
 */
export async function installAssets(os: Pick<PluginOs, 'fs' | 'paths'>): Promise<string> {
  const dir = `${os.paths.data}/assets/${ASSET_VERSION}`;
  const marker = `${dir}/.installed`;
  const done = await os.fs.stat(marker).then(
    () => true,
    () => false,
  );
  if (done) return dir;
  for (const [name, text] of Object.entries(ASSETS)) {
    const file = `${dir}/${name}`;
    await os.fs.mkdir(file.slice(0, file.lastIndexOf('/')));
    await os.fs.writeText(file, text);
  }
  await os.fs.writeText(marker, ASSET_VERSION);
  return dir;
}
