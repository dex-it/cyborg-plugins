// Разбор причин расхождений: node bench/probe.ts --variant <имя>=<harness-app>[@groups] ... [--runs 5] [--json <файл>] [--no-sandbox]
// Варианты идут вперемешку на одной машине: прогон 1 - все по очереди, прогон 2 - все по очереди. Так «до» и «после» сравнимы.
// `@groups` - все виды поставки в одной группе рендера (`plugins.uiGroups` файла пользователя): оценка вклада процессов рендера.
// Числа этапов считаются от запуска процесса по часам стены.

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { toolbox } from '@cyborg-plugins/fixtures';
import { launch, sleep, until, type Running, type Session } from './app.ts';
import { classify, parseProcessTable } from './memory.ts';

const { values } = parseArgs({ options: { variant: { type: 'string', multiple: true }, runs: { type: 'string' }, json: { type: 'string' }, 'no-sandbox': { type: 'boolean' } } });
const RUNS = Number(values.runs ?? 5);
const variants = (values.variant ?? []).map((v) => {
  const [name, rest] = v.split('=') as [string, string];
  const [dir, flag] = rest.split('@') as [string, string | undefined];
  const dist = path.join(path.resolve(dir), 'dist');
  const bundle = JSON.parse(readFileSync(path.join(dist, 'bundle.json'), 'utf8')) as { enabled: string[] };
  return { name, dist, enabled: bundle.enabled, grouped: flag === 'groups', electron: createRequire(path.join(path.resolve(dir), 'package.json'))('electron') as string };
});
type Variant = (typeof variants)[number];

const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'cyborg-probe-')));
const repo = path.join(base, 'repo');
const home = path.join(base, 'home');
const workspace = path.join(base, 'bench.cyws');
for (const dir of [repo, home]) mkdirSync(dir);
const git = (...args: string[]): void => void execFileSync('git', ['-c', 'user.name=bench', '-c', 'user.email=bench@example.com', '-c', 'commit.gpgsign=false', '-C', repo, ...args], { stdio: 'pipe' });
git('init', '-q', '-b', 'main');
writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
git('add', 'a.txt');
git('commit', '-q', '-m', 'init');
git('remote', 'add', 'origin', 'https://github.com/acme/demo.git');
writeFileSync(path.join(repo, 'a.txt'), 'hello\nchanged\n');
const box = toolbox({ gh: { items: 30 } });

const filesUnder = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(path.join(dir, e.name)) : [path.join(dir, e.name)]));

interface Snapshot {
  readonly phase: string;
  readonly plugins: readonly { readonly state: string }[];
  readonly layout: readonly { readonly kind: string; readonly pluginId: string; readonly area: string; readonly url: string }[];
}
interface App extends Running {
  readonly userData: string;
  readonly spawnedAt: number;
  readonly lines: [number, string][];
  viewUrl(pluginId: string): () => Promise<string | undefined>;
}

async function withApp<T>(variant: Variant, seed: string, work: (app: App) => Promise<T>, extra: readonly string[] = []): Promise<T> {
  const userData = mkdtempSync(path.join(base, 'data-'));
  cpSync(seed, userData, { recursive: true });
  const env = { ...process.env, ...box.env, HOME: home, SHELL: path.join(box.bin, 'shell') };
  const spawnedAt = Date.now();
  const running = await launch(variant.electron, [variant.dist, `--user-data-dir=${userData}`, `--workspace=${workspace}`, ...extra, ...(values['no-sandbox'] ? ['--no-sandbox'] : [])], env);
  const lines: [number, string][] = [];
  const viewUrl = (pluginId: string) => async (): Promise<string | undefined> => {
    const snapshot = await running.page.evaluate<Snapshot>('window.cyborgApp.pluginsSnapshot()');
    return snapshot.layout.find((e) => e.kind === 'view' && e.pluginId === pluginId && e.area !== 'modal')?.url;
  };
  try {
    return await work({ ...running, userData, spawnedAt, lines, viewUrl });
  } finally {
    await running.stop();
    rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

const VIEW_PLUGINS = ['projects', 'sessions', 'files', 'viewer', 'search', 'trackers', 'remote-sessions', 'project-passport', 'claude-extensions', 'command-buttons'];

async function prepare(variant: Variant, seed: string): Promise<void> {
  mkdirSync(seed);
  const plugins = { enabled: variant.enabled, ...(variant.grouped && { uiGroups: { all: VIEW_PLUGINS } }) };
  writeFileSync(path.join(seed, 'cyborg.json'), JSON.stringify({ plugins, settings: { projects: { $version: 1, items: [{ id: 'bench', name: 'Bench', description: '', repos: [repo] }] } } }));
  await withApp(variant, seed, async (app) => {
    const projects = await app.frame('кадр проектов', app.viewUrl('projects'));
    await until('проект выбран', () =>
      projects.evaluate<boolean>("(() => { const list = document.querySelector('cy-list'); if (!list) return false; list.dispatchEvent(new CustomEvent('cy-select', { detail: { id: 'bench' } })); return true; })()"),
    );
    const state = path.join(app.userData, 'state');
    await until('выбор проекта записан', () => existsSync(state) && filesUnder(state).some((f) => /"lastProjectId":\s*"bench"/.test(readFileSync(f, 'utf8'))));
    cpSync(state, path.join(seed, 'state'), { recursive: true });
    for (const name of ['cyborg.json', 'delivery-offered.json']) cpSync(path.join(app.userData, name), path.join(seed, name));
  });
}

const settled = (app: App): Promise<true> =>
  until('плагины подняты', async () => {
    const s = await app.page.evaluate<Snapshot>('window.cyborgApp.pluginsSnapshot()');
    return s.phase === 'ready' && s.plugins.every((p) => p.state === 'active' || p.state === 'waiting') ? true : undefined;
  });

/** Метрики одного запуска: имя - число. */
type Run = Record<string, number>;

function pss(pid: number): number {
  return Number(/^Pss:\s+(\d+) kB/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'))?.[1] ?? 0) / 1024;
}

function memory(app: App, out: Run): void {
  const table = parseProcessTable(execFileSync('ps', ['-axww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
  const found = classify(table, app.userData);
  const sum = (pids: readonly number[]): number => pids.reduce((total, pid) => total + pss(pid), 0);
  out['mem.main'] = sum([found.main]);
  out['mem.renderers'] = sum(found.renderers);
  out['mem.hosts'] = sum(found.hosts);
  out['mem.other'] = sum(found.others);
  out['mem.total'] = out['mem.main'] + out['mem.renderers'] + out['mem.hosts'] + out['mem.other'];
  out['count.renderers'] = found.renderers.length;
  out['count.hosts'] = found.hosts.length;
  found.renderers.map(pss).sort((a, b) => b - a).forEach((v, i) => (out[`mem.renderer#${String(i + 1)}`] = v));
}

function journal(app: App, out: Run): void {
  const dir = path.join(app.userData, 'diagnostics');
  if (!existsSync(dir)) return;
  const activated: { at: number; pluginId: string; ms: number }[] = [];
  for (const file of filesUnder(dir)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.includes('"activated"')) continue;
      const record = JSON.parse(line) as { at: number; entry?: { kind: string; pluginId: string; ms: number } };
      if (record.entry?.kind === 'activated') activated.push({ at: record.at, pluginId: record.entry.pluginId, ms: record.entry.ms });
    }
  }
  if (activated.length === 0) return;
  for (const a of activated) out[`activate.${a.pluginId}`] = a.ms;
  const first = activated[0]!;
  const last = activated.at(-1)!;
  out['t.activation.start'] = first.at - first.ms - app.spawnedAt;
  out['t.activation.end'] = last.at - app.spawnedAt;
  out['activate.sum'] = activated.reduce((s, a) => s + a.ms, 0);
}

interface Timing {
  readonly origin: number;
  readonly dcl: number;
  readonly load: number;
}
const TIMING = "(() => { const n = performance.getEntriesByType('navigation')[0]; return { origin: performance.timeOrigin, dcl: n?.domContentLoadedEventEnd ?? 0, load: n?.loadEventEnd ?? 0 }; })()";

async function startup(variant: Variant, seed: string): Promise<Run> {
  return withApp(variant, seed, async (app) => {
    const out: Run = {};
    const tree = await app.frame('кадр дерева', app.viewUrl('files'));
    await until('файл в дереве', () => tree.evaluate<boolean>("document.body.textContent.includes('a.txt')"));
    out['t.ready'] = Date.now() - app.spawnedAt;
    await settled(app);
    out['t.settled'] = Date.now() - app.spawnedAt;
    const windowTiming = await app.page.evaluate<Timing>(TIMING);
    out['t.window.origin'] = windowTiming.origin - app.spawnedAt;
    out['t.window.dcl'] = windowTiming.origin - app.spawnedAt + windowTiming.dcl;
    for (const id of ['projects', 'files', 'sessions', 'viewer', 'trackers']) {
      const frame = await app.frame(`кадр ${id}`, app.viewUrl(id));
      const timing = await frame.evaluate<Timing>(TIMING);
      out[`t.frame.${id}.origin`] = timing.origin - app.spawnedAt;
      out[`t.frame.${id}.load`] = timing.origin - app.spawnedAt + timing.load;
    }
    await sleep(3000);
    memory(app, out);
    journal(app, out);
    return out;
  });
}

/** Один запуск вне замеров: операции ядра по порядку до появления дерева (флаг --trace-args) и загрузка ресурсов кадра дерева. */
async function trace(variant: Variant, seed: string): Promise<unknown> {
  return withApp(
    variant,
    seed,
    async (app) => {
      const tree = await app.frame('кадр дерева', app.viewUrl('files'));
      await until('файл в дереве', () => tree.evaluate<boolean>("document.body.textContent.includes('a.txt')"));
      const ready = Date.now() - app.spawnedAt;
      await settled(app);
      await sleep(1000);
      const ops: { t: number; ms: number; caller: string; target: string; args?: string | undefined }[] = [];
      for (const file of filesUnder(path.join(app.userData, 'diagnostics'))) {
        for (const line of readFileSync(file, 'utf8').split('\n')) {
          if (!line.includes('"trace"')) continue;
          const { record } = JSON.parse(line) as { record?: { kind: string; at: number; durationMs: number; caller: string; target: string; args?: string } };
          if (record?.kind === 'operation' && record.at - app.spawnedAt < ready + 100) ops.push({ t: record.at - app.spawnedAt, ms: record.durationMs, caller: record.caller, target: record.target, args: record.args?.slice(0, 120) });
        }
      }
      const resources = await tree.evaluate<unknown>("({ origin: performance.timeOrigin, entries: performance.getEntriesByType('resource').map((e) => ({ name: e.name.split('/').slice(-2).join('/'), start: e.startTime, end: e.responseEnd })) })");
      return { ready, ops: ops.sort((a, b) => a.t - b.t), tree: resources };
    },
    ['--trace-args'],
  );
}

/** Первый файл и окно редактора: настоящий Monaco во фрейме - и цена его загрузки по требованию. Снимок окна - для глаза. */
async function editors(variant: Variant, seed: string, shot: string | undefined): Promise<Run> {
  return withApp(variant, seed, async (app) => {
    const tree = await app.frame('кадр дерева', app.viewUrl('files'));
    await until('файл в дереве', () => tree.evaluate<boolean>("document.body.textContent.includes('a.txt')"));
    await settled(app);
    const viewer = await app.frame('кадр просмотра', app.viewUrl('viewer'));
    await sleep(1000);
    // Изменённый файл показан сравнением: редакторов в нём два, рабочий текст - в одном из них.
    const shown = "[...document.querySelectorAll('.monaco-editor')].some((e) => e.textContent.includes('changed') && getComputedStyle(e.querySelector('.view-lines')).position === 'absolute')";
    const out: Run = {};
    let t0 = Date.now();
    await until('щелчок по файлу', () => tree.evaluate<boolean>("(() => { const row = [...document.querySelectorAll('[role=treeitem]')].find((r) => r.textContent.includes('a.txt')); if (!row) return false; row.click(); return true; })()"));
    await until('файл в редакторе', () => viewer.evaluate<boolean>(shown), 20_000).catch(async (error: unknown) => {
      console.error(await viewer.evaluate<string>("document.body.innerHTML.slice(0, 3000)"));
      throw error;
    });
    out['open.first-file'] = Date.now() - t0;
    await sleep(500);
    if (shot !== undefined) {
      const { data } = (await app.page.send('Page.captureScreenshot')) as { data: string };
      writeFileSync(`${shot}-file.png`, Buffer.from(data, 'base64'));
    }
    memory(app, out);
    for (const key of Object.keys(out)) if (key.startsWith('mem.') || key.startsWith('count.')) {
      if (key === 'mem.total' || key === 'mem.renderers') out[`file-open.${key}`] = out[key]!;
      delete out[key];
    }
    t0 = Date.now();
    await app.page.evaluate("void window.cyborgApp.runCommand('agent-claude-code.claude-md.edit')");
    const src = await until('окно редактора', async () => (await app.page.evaluate<string | undefined>(MODAL_SRC)) || undefined);
    const modalFrame = await app.frame('кадр редактора', async () => src);
    await until('редактор в окне', () => modalFrame.evaluate<boolean>("document.querySelector('.monaco-editor .view-lines') !== null"));
    out['open.editor-window'] = Date.now() - t0;
    return out;
  });
}

const MODAL_SRC = "document.querySelector('dialog.layer-modal[open] iframe')?.src";

async function modal(app: App, out: Run, label: string, command: string, condition: string, then?: (frame: Session) => Promise<void>): Promise<void> {
  const t0 = Date.now();
  await app.page.evaluate(`void window.cyborgApp.runCommand(${JSON.stringify(command)})`);
  const src = await until(`окно ${command}`, async () => (await app.page.evaluate<string | undefined>(MODAL_SRC)) || undefined);
  out[`ui.${label}.dialog`] = Date.now() - t0;
  const frame = await app.frame(`кадр ${command}`, async () => src);
  out[`ui.${label}.target`] = Date.now() - t0;
  await until(`содержимое ${command}`, () => frame.evaluate<boolean>(condition));
  out[`ui.${label}.content`] = Date.now() - t0;
  const timing = await frame.evaluate<Timing>(TIMING);
  out[`ui.${label}.frame.origin`] = timing.origin - t0;
  out[`ui.${label}.frame.load`] = timing.origin - t0 + timing.load;
  await then?.(frame);
  await app.page.evaluate("document.querySelector('dialog.layer-modal .layer-modal-close').click()");
  await until('окно закрыто', () => app.page.evaluate<boolean>("document.querySelector('dialog.layer-modal') === null"));
}

async function query(frame: Session, text: string, condition: string): Promise<number> {
  await frame.evaluate(`(() => {
    window.__bench = undefined;
    const t0 = performance.now();
    const observer = new MutationObserver(() => { if (${condition}) { window.__bench = performance.now() - t0; observer.disconnect(); } });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    const field = document.getElementById('query');
    field.value = ${JSON.stringify(text)};
    field.dispatchEvent(new Event('input'));
    return true;
  })()`);
  return until(`результат «${text}»`, async () => (await frame.evaluate<number | null>('window.__bench ?? null')) ?? undefined);
}

async function ui(variant: Variant, seed: string): Promise<Run> {
  return withApp(variant, seed, async (app) => {
    const tree = await app.frame('кадр дерева', app.viewUrl('files'));
    await until('файл в дереве', () => tree.evaluate<boolean>("document.body.textContent.includes('a.txt')"));
    await settled(app);
    await sleep(1000);
    const out: Run = {};
    const field = "document.getElementById('query') !== null";
    await modal(app, out, 'search-files', 'search.open-files', field, async (frame) => {
      out['ui.search-files.result'] = await query(frame, 'a.t', "document.querySelector('.hit .name')?.textContent === 'a.txt'");
    });
    await modal(app, out, 'search-text', 'search.open-text', field);
    await modal(app, out, 'ext-markets', 'claude-extensions.open-marketplaces', "document.body.textContent.includes('smoke-market')");
    await modal(app, out, 'ext-installed', 'claude-extensions.open-installed', "document.body.textContent.includes('smk-plugin')");
    return out;
  });
}

const median = (xs: readonly number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};

const results = new Map<string, Run[]>(variants.map((v) => [v.name, []]));
const traces: Record<string, unknown> = {};
try {
  for (const v of variants) await prepare(v, path.join(base, `seed-${v.name}`));
  for (const v of variants) traces[v.name] = await trace(v, path.join(base, `seed-${v.name}`));
  for (let i = 0; i < RUNS; i++) {
    for (const v of variants) {
      const seed = path.join(base, `seed-${v.name}`);
      results.get(v.name)!.push({ ...(await startup(v, seed)), ...(await ui(v, seed)), ...(await editors(v, seed, i === 0 && values.json !== undefined ? `${path.dirname(values.json)}/shot-${v.name}` : undefined)) });
    }
    console.log(`probe: прогон ${String(i + 1)} из ${String(RUNS)}`);
  }
} finally {
  box[Symbol.dispose]();
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

const keys = [...new Set([...results.values()].flat().flatMap((r) => Object.keys(r)))].sort();
console.log(`| метрика | ${variants.map((v) => v.name).join(' | ')} |`);
console.log(`|---|${variants.map(() => '---').join('|')}|`);
for (const key of keys) {
  console.log(`| ${key} | ${variants.map((v) => { const all = results.get(v.name)!.flatMap((r) => (r[key] === undefined ? [] : [r[key]])); return all.length ? median(all).toFixed(1) : '-'; }).join(' | ')} |`);
}
if (values.json) writeFileSync(values.json, JSON.stringify({ runs: Object.fromEntries(results), traces }, null, 2));
