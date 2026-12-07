// npm run bench -- --app <harness-app> [--runs 5] [--json <файл>] [--no-sandbox]
// Те же замеры, что scripts/bench.mjs ai-cyborg, на приложении из бандла ai-cyborg: старт, память, вывод терминала, окна
// поиска и «Расширений», размеры бандлов. Имена метрик общие, поэтому bench/report.ts сравнивает их напрямую.
// Приложение уже собрано (`npm run build` в harness-app). Нужны дисплей (на Linux xvfb-run) и `npm run harness:link`.
// Программы подставные (fixtures/), сеть не нужна. Цифры загруженной машины итогом не считаются: итоговые снимает CI.

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { cpus, loadavg, release, tmpdir, type as osType } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { toolbox } from '@cyborg-plugins/fixtures';
import { launch, sleep, until, type Running, type Session } from './app.ts';
import type { Budgets } from './compare.ts';
import { appMemory } from './memory.ts';

const { values } = parseArgs({ options: { app: { type: 'string' }, runs: { type: 'string' }, json: { type: 'string' }, 'no-sandbox': { type: 'boolean' } } });
if (!values.app) {
  console.error('bench: нужен --app <каталог harness-app>');
  process.exit(2);
}
const appDir = path.resolve(values.app);
const dist = path.join(appDir, 'dist');
if (!existsSync(path.join(dist, 'bundle.json'))) {
  console.error(`bench: нет ${dist}/bundle.json, сначала npm run build в harness-app`);
  process.exit(2);
}
const bundle = JSON.parse(readFileSync(path.join(dist, 'bundle.json'), 'utf8')) as { id: string; enabled: string[] };
const electron = createRequire(path.join(appDir, 'package.json'))('electron') as string;
const budgets = JSON.parse(readFileSync(path.join(import.meta.dirname, 'budgets.json'), 'utf8')) as Budgets;
const RUNS = Math.max(1, Number(values.runs ?? 5));
const mem = process.platform === 'darwin' ? 'footprint' : 'Pss';

// ---------- стенд ----------

const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'cyborg-bench-')));
const repo = path.join(base, 'repo');
const home = path.join(base, 'home');
const seed = path.join(base, 'seed');
const workspace = path.join(base, 'bench.cyws');
for (const dir of [repo, home, seed]) mkdirSync(dir);
const git = (...args: string[]): void => void execFileSync('git', ['-c', 'user.name=bench', '-c', 'user.email=bench@example.com', '-c', 'commit.gpgsign=false', '-C', repo, ...args], { stdio: 'pipe' });
git('init', '-q', '-b', 'main');
writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
git('add', 'a.txt');
git('commit', '-q', '-m', 'init');
git('remote', 'add', 'origin', 'https://github.com/acme/demo.git');
writeFileSync(path.join(repo, 'a.txt'), 'hello\nchanged\n');
const box = toolbox({ gh: { items: 30 } });
// Проект - в слое пользователя: корни из одного файла воркспейса ядро не открывает.
writeFileSync(path.join(seed, 'cyborg.json'), JSON.stringify({ plugins: { enabled: bundle.enabled }, settings: { projects: { $version: 1, items: [{ id: 'bench', name: 'Bench', description: '', repos: [repo] }] } } }));

interface App extends Running {
  readonly userData: string;
  /** `performance.now()` перед запуском процесса. */
  readonly startedAt: number;
  /** Адрес вида плагина в раскладке окна. */
  viewUrl(pluginId: string, name?: string): () => Promise<string | undefined>;
}

interface Snapshot {
  readonly phase: string;
  readonly plugins: readonly { readonly state: string }[];
  readonly layout: readonly { readonly kind: string; readonly pluginId: string; readonly name: string; readonly area: string; readonly url: string }[];
}

async function withApp<T>(work: (app: App) => Promise<T>): Promise<T> {
  const userData = mkdtempSync(path.join(base, 'data-'));
  cpSync(seed, userData, { recursive: true });
  const env = { ...process.env, ...box.env, HOME: home, SHELL: path.join(box.bin, 'shell') };
  const startedAt = performance.now();
  const running = await launch(electron, [dist, `--user-data-dir=${userData}`, `--workspace=${workspace}`, ...(values['no-sandbox'] ? ['--no-sandbox'] : [])], env);
  const viewUrl = (pluginId: string, name?: string) => async (): Promise<string | undefined> => {
    const snapshot = await running.page.evaluate<Snapshot>('window.cyborgApp.pluginsSnapshot()');
    return snapshot.layout.find((e) => e.kind === 'view' && e.pluginId === pluginId && e.area !== 'modal' && (name === undefined || e.name === name))?.url;
  };
  try {
    return await work({ ...running, userData, startedAt, viewUrl });
  } catch (error) {
    console.error(`--- stderr приложения ---\n${running.stderr().slice(-4000)}\n---`);
    throw error;
  } finally {
    await running.stop();
    rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

const allActive = (app: App): Promise<true> =>
  until('все плагины активны', async () => {
    const s = await app.page.evaluate<Snapshot>('window.cyborgApp.pluginsSnapshot()');
    return s.phase === 'ready' && s.plugins.length === bundle.enabled.length && s.plugins.every((p) => p.state === 'active') ? true : undefined;
  });

/** Окно готово как в базе: выбран проект, в дереве есть изменённый файл. Возвращает мс от запуска процесса. */
async function ready(app: App): Promise<number> {
  const tree = await app.frame('кадр дерева', app.viewUrl('files'));
  await until('файл в дереве', () => tree.evaluate<boolean>("document.body.textContent.includes('a.txt')"));
  return performance.now() - app.startedAt;
}

const filesUnder = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(path.join(dir, e.name)) : [path.join(dir, e.name)]));

/** Прогрев вне замеров: человек выбирает проект, приложение запоминает его; эти файлы получает каждый прогон. */
async function prepare(): Promise<void> {
  await withApp(async (app) => {
    await allActive(app);
    const projects = await app.frame('кадр проектов', app.viewUrl('projects'));
    await until('проект выбран', () =>
      projects.evaluate<boolean>("(() => { const list = document.querySelector('cy-list'); if (!list) return false; list.dispatchEvent(new CustomEvent('cy-select', { detail: { id: 'bench' } })); return true; })()"),
    );
    const state = path.join(app.userData, 'state');
    await until('выбор проекта записан', () => existsSync(state) && filesUnder(state).some((f) => /"lastProjectId":\s*"bench"/.test(readFileSync(f, 'utf8'))));
    await ready(app);
    cpSync(state, path.join(seed, 'state'), { recursive: true });
    for (const name of ['cyborg.json', 'delivery-offered.json']) cpSync(path.join(app.userData, name), path.join(seed, name));
  });
}

// ---------- терминал ----------

const median = (xs: readonly number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};

/**
 * Новая вкладка, в которой подставной claude отвечает на строку. Его приветствие на экране ждать нельзя: следом он печатает аргументы запуска,
 * и с длинным системным промптом приветствие уезжает за верх терминала, а на экране есть только видимые строки.
 */
async function newSession(app: App): Promise<Session> {
  const view = await app.frame('кадр сессий', app.viewUrl('sessions'));
  await until('кнопка новой сессии', () => view.evaluate<boolean>("(() => { const b = document.getElementById('new'); if (!b) return false; b.click(); return true; })()"));
  try {
    await until('вывод claude в терминале', () => view.evaluate<boolean>("document.querySelector('.xterm-helper-textarea') !== null && [...document.querySelectorAll('.xterm-rows')].some((e) => e.textContent.trim() !== '')"));
    await typed(view, 'ready', 'got: [ready]');
  } catch (error) {
    // По журналу приложения причину не видно: состояние кадра - есть ли терминал, что на нём, видим ли кадр.
    const state = await view
      .evaluate<string>(
        "JSON.stringify({ visibility: document.visibilityState, focus: document.hasFocus(), terminals: [...document.querySelectorAll('.xterm-rows')].map((e) => ({ shown: e.offsetParent !== null, tail: e.textContent.trim().slice(-120) })) })",
      )
      .catch(String);
    throw new Error(`${error instanceof Error ? error.message : String(error)}; кадр: ${state}`);
  }
  return view;
}

/** Строка в терминал вставкой (как человек) и время до появления `needle` на экране, мс по часам кадра. */
async function typed(view: Session, input: string, needle: string, timeout = 120_000): Promise<number> {
  await view.evaluate(`(() => {
    window.__bench = undefined;
    const seen = () => [...document.querySelectorAll('.xterm-rows')].some((e) => e.textContent.includes(${JSON.stringify(needle)}));
    const t0 = performance.now();
    const observer = new MutationObserver(() => { if (seen()) { window.__bench = performance.now() - t0; observer.disconnect(); } });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    const data = new DataTransfer();
    data.setData('text/plain', ${JSON.stringify(`${input}\r`)});
    document.querySelector('.xterm-helper-textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    return true;
  })()`);
  return until(`«${needle}» на экране`, async () => (await view.evaluate<number | null>('window.__bench ?? null')) ?? undefined, timeout);
}

async function benchTerminal(): Promise<Record<string, number>> {
  return withApp(async (app) => {
    await ready(app);
    await allActive(app);
    const view = await newSession(app);
    const echoes: number[] = [];
    for (let i = 0; i < 30; i++) {
      echoes.push(await typed(view, `p${i}`, `got: [p${i}]`));
      await sleep(30);
    }
    const out: Record<string, number> = { 'терминал: задержка эха, медиана 30 проб, мс': median(echoes) };
    out['терминал: вывод 50000 строк, до последней строки на экране, мс'] = await typed(view, 'flood 50000 100', 'FLOOD-DONE 50000');
    // Поток мелких кусков растущего объёма: квадратичное копирование на любом участке пути видно по росту времени на строку.
    for (const lines of budgets.linear.sizes) out[budgets.linear.metric.replace('{lines}', String(lines))] = await typed(view, `trickle ${lines}`, `FLOOD-DONE ${lines}`, 600_000);
    return out;
  });
}

// ---------- старт, память, окна ----------

async function benchApp(): Promise<Record<string, number>> {
  return withApp(async (app) => {
    const readyMs = await ready(app);
    await allActive(app);
    await sleep(3000);
    const idle = appMemory(app.userData);
    return {
      'старт: проект и дерево, мс': readyMs,
      [`память ${mem}: окно без сессий: главный, МиБ`]: idle.main,
      [`память ${mem}: окно без сессий: рендерер, МиБ`]: idle.renderer,
      [`память ${mem}: окно без сессий: хосты плагинов и pty, МиБ`]: idle.hosts,
      [`память ${mem}: окно без сессий: все процессы, МиБ`]: idle.total,
    };
  });
}

const MODAL_SRC = "document.querySelector('dialog.layer-modal[open] iframe')?.src";

/** Окно плагина командой меню: мс до появления `condition` в кадре, затем действия `then`, затем закрытие. */
async function modal(app: App, command: string, condition: string, then?: (frame: Session) => Promise<void>): Promise<number> {
  const t0 = performance.now();
  await app.page.evaluate(`void window.cyborgApp.runCommand(${JSON.stringify(command)})`);
  const frame = await app.frame(`окно ${command}`, async () => (await app.page.evaluate<string | undefined>(MODAL_SRC)) || undefined);
  await until(`содержимое ${command}`, () => frame.evaluate<boolean>(condition));
  const ms = performance.now() - t0;
  await then?.(frame);
  await app.page.evaluate("document.querySelector('dialog.layer-modal .layer-modal-close').click()");
  await until('окно закрыто', () => app.page.evaluate<boolean>("document.querySelector('dialog.layer-modal') === null"));
  return ms;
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

async function benchUi(): Promise<Record<string, number>> {
  return withApp(async (app) => {
    await ready(app);
    await allActive(app);
    const out: Record<string, number> = {};
    const field = "document.getElementById('query') !== null";
    out['поиск файла: окно открыто, мс'] = await modal(app, 'search.open-files', field, async (frame) => {
      out['поиск файла: результат по запросу «a.t», мс'] = await query(frame, 'a.t', "document.querySelector('.hit .name')?.textContent === 'a.txt'");
    });
    out['поиск в файлах: окно открыто, мс'] = await modal(app, 'search.open-text', field, async (frame) => {
      out['поиск в файлах: результат по запросу «changed», мс'] = await query(frame, 'changed', "document.querySelector('.hit') !== null");
    });
    out['«Расширения»: магазины, строки видны, мс'] = await modal(app, 'claude-extensions.open-marketplaces', "document.body.textContent.includes('smoke-market')");
    out['«Расширения»: установленные, строки видны, мс'] = await modal(app, 'claude-extensions.open-installed', "document.body.textContent.includes('smk-plugin')");
    return out;
  });
}

function benchBundles(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const name of ['main.js', 'preload.js', 'renderer/app.js', 'renderer/styles.css']) out[`бандл ${name}, КиБ`] = statSync(path.join(dist, name)).size / 1024;
  out['dist целиком без sourcemap, МиБ'] = filesUnder(dist).filter((f) => !f.endsWith('.map')).reduce((sum, f) => sum + statSync(f).size, 0) / 2 ** 20;
  return out;
}

// ---------- прогон ----------

const text = (command: string, args: string[]): string => {
  try {
    return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
};
const environment = {
  platform: process.platform,
  machine: process.platform === 'darwin' ? text('sysctl', ['-n', 'hw.model']) : osType(),
  cpu: `${cpus()[0]?.model ?? '?'} x${cpus().length}`,
  os: `${osType()} ${release()}`,
  node: process.version,
  electron: (createRequire(path.join(appDir, 'package.json'))('electron/package.json') as { version: string }).version,
  commit: text('git', ['-C', appDir, 'rev-parse', '--short', 'HEAD']),
  bundle: bundle.id,
  loadavgAtStart: loadavg().map((x) => Number(x.toFixed(2))),
};

const runs: Record<string, number>[] = [];
const failures: string[] = [];
try {
  await prepare();
  for (let i = 0; i < RUNS; i++) {
    const run: Record<string, number> = {};
    for (const [name, measure] of [['app', benchApp], ['terminal', benchTerminal], ['ui', benchUi], ['bundles', async () => benchBundles()]] as const) {
      try {
        Object.assign(run, await measure());
      } catch (error) {
        const message = `прогон ${i + 1}, ${name}: ${error instanceof Error ? error.message : String(error)}`;
        console.error(`bench: ОШИБКА: ${message}`);
        failures.push(message);
      }
    }
    runs.push(run);
    console.log(`bench: прогон ${i + 1} из ${RUNS} готов, нагрузка ${loadavg().map((x) => x.toFixed(2)).join(' ')}`);
  }
} catch (error) {
  failures.push(`подготовка: ${error instanceof Error ? error.message : String(error)}`);
  console.error(`bench: ОШИБКА: ${failures.at(-1)}`);
} finally {
  box[Symbol.dispose]();
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

const summary = Object.fromEntries(
  [...new Set(runs.flatMap((r) => Object.keys(r)))].map((key) => {
    const all = runs.flatMap((r) => (r[key] === undefined ? [] : [r[key]]));
    return [key, { n: all.length, min: Math.min(...all), median: median(all), max: Math.max(...all) }];
  }),
);
console.log('\nметрика | прогонов | минимум | медиана | максимум');
for (const [key, s] of Object.entries(summary)) console.log(`${key} | ${s.n} | ${s.min.toFixed(2)} | ${s.median.toFixed(2)} | ${s.max.toFixed(2)}`);
if (values.json) writeFileSync(values.json, JSON.stringify({ environment, runs, summary, failures }, null, 2));
process.exitCode = failures.length ? 1 : 0;
