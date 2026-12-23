// Перенос test/static-guards.test.ts ai-cyborg под плагины и кадры видов: вместо src/renderer и src/main - виды и главные части плагинов.
// Замена двух проверок: поиск у удалённой вкладки проверяется поведением (plugins/code/search/test/remote.test.ts), а не текстом исходника;
// ключ уведомления не нужен - id уведомления уникальный и выдаётся ядром (parity/ai-cyborg-tests.json, список невыполнимого).
// Здесь же храповик V-02: прямых обращений плагинов к electron, node:* и модулям Node нет.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadCatalog } from '../lib/catalog.ts';
import { REPO_ROOT } from '../lib/util.ts';

interface Source {
  readonly plugin: string;
  /** Путь внутри плагина через «/». */
  readonly file: string;
  /** Код без строк-комментариев: упоминание запрещённого в пояснении не считается использованием. */
  readonly text: string;
}

const strip = (text: string): string => text.split('\n').filter((line) => !/^\s*(\/\/|\/?\*)/.test(line)).join('\n');
const SKIP = new Set(['test', 'node_modules', 'dist']);

function walk(root: string, dir = ''): string[] {
  return readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = dir === '' ? e.name : `${dir}/${e.name}`;
    if (e.isDirectory()) return SKIP.has(e.name) ? [] : walk(root, rel);
    return /\.(ts|js|mjs|cjs|html)$/.test(e.name) && !e.name.endsWith('.d.ts') ? [rel] : [];
  });
}

const plugins = loadCatalog(REPO_ROOT).plugins;
const sources: Source[] = plugins.flatMap((p) => walk(p.dir).map((file) => ({ plugin: p.id, file, text: strip(readFileSync(path.join(p.dir, file), 'utf8')) })));

// Закрытые перечни ведутся по плагинам приложения ai-cyborg: бандл `ai-cyborg` и то, что в него входит.
const COVERED = new Set(['agent-claude-code', 'files', 'git', 'projects', 'search', 'viewer', 'remote-sessions', 'session-isolation', 'session-notifications', 'sessions', 'trackers', 'claude-extensions', 'command-buttons', 'next-actions', 'project-passport']);
const covered = sources.filter((s) => COVERED.has(s.plugin));
const at = (s: Source): string => `${s.plugin}/${s.file}`;

const matches = (files: readonly Source[], pattern: RegExp): string[] => files.flatMap((s) => [...s.text.matchAll(pattern)].map((m) => `${at(s)}: ${m[0]}`));

const MARKUP = /\b(innerHTML|outerHTML|insertAdjacentHTML|createContextualFragment)\b|document\.write\b/g;
const WINDOW_STORAGE = /\blocalStorage\b|\bsessionStorage\b|\bindexedDB\b|document\.cookie/g;
const STATE_SET = /\bctx\.state\.set\(|\bthis\.state\.set\(/g;
const WRITE = /\bfs\.(write|append|rename|copy|mkdir|remove)\w*\(|\.writeText\(|\.writeAtomic\(|secrets\.set\(|state\??\.set\(|config\??\.(set|update)\(/;
const OWN_DIALOG = /<dialog\b|createElement\(\s*['"]dialog['"]|\bel\(\s*['"]dialog['"]/g;

const writers = (files: readonly Source[]): string[] => files.filter((s) => s.file !== 'assets.generated.ts' && WRITE.test(s.text)).map(at).sort();

const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm;
const forbiddenImport = (name: string): boolean => name === 'electron' || name.startsWith('electron/') || name.startsWith('node:') || builtinModules.includes(name.split('/')[0] ?? '');

const directAccess = (files: readonly Source[]): string[] =>
  files
    // assets.generated.ts несёт тексты скриптов строками: это содержимое для записи на диск, а не код плагина.
    .filter((s) => s.file !== 'assets.generated.ts' && !s.file.endsWith('.html'))
    // Строка `node -e '...'` - текст команды для удалённого хоста (remote-sessions/install.ts), в процессе плагина она не выполняется.
    .flatMap((s) => [...s.text.replace(/^.*\bnode -e '.*$/gm, '').matchAll(IMPORT)].filter((m) => forbiddenImport(m[1] ?? '')).map((m) => `${at(s)}: ${m[1] ?? ''}`));

const sample = (text: string, file = 'ui/x.ts'): Source[] => [{ plugin: 'sample', file, text }];

describe('данные задачи и MR - текстом (FR-1018)', () => {
  it('в плагинах нет разметки из строки: innerHTML, outerHTML, insertAdjacentHTML, document.write, createContextualFragment', () => {
    assert.ok(sources.length > 50, 'исходники плагинов не найдены');
    assert.deepEqual(matches(sources, MARKUP), []);
    assert.equal(matches(sample('node.innerHTML = x; document.write(y)'), MARKUP).length, 2, 'проверка видит нарушение');
  });
});

describe('привязка задачи и MR к сессии только в памяти (FR-1015, FR-2014)', () => {
  it('хранилища окна нет ни у одного вида: память вида - только ctx.state', () => {
    assert.deepEqual(matches(sources, WINDOW_STORAGE), []);
    assert.equal(matches(sample('localStorage.setItem(a, b)'), WINDOW_STORAGE).length, 1);
  });

  it('в память вида пишут только настройки: перечень файлов и ключей закрыт, ни одной - про задачи, MR и сессии', () => {
    const files = [...new Set(covered.filter((s) => s.text.match(STATE_SET)).map(at))].sort();
    assert.deepEqual(files, ['claude-extensions/ui/extensions.ts', 'search/ui/search.ts', 'sessions/ui/view-memory.ts', 'trackers/ui/prefs.ts']);

    const text = (name: string): string => covered.find((s) => at(s) === name)?.text ?? '';
    const fields = (name: string, type: string): string[] => {
      const body = new RegExp(`interface ${type} \\{([\\s\\S]*?)\\n\\}`).exec(text(name))?.[1] ?? '';
      return [...body.matchAll(/^\s*(?:readonly )?(\w+)\??:/gm)].map((m) => m[1] ?? '');
    };
    assert.deepEqual(fields('sessions/ui/view-memory.ts', 'ViewMemoryData'), ['fontSize', 'order', 'modes', 'sideBox']);
    // sideBox - только место и размер окна «Вопрос по сессии».
    assert.deepEqual(fields('sessions/ui/side-geometry.ts', 'Box'), ['left', 'top', 'width', 'height']);
    assert.deepEqual(fields('search/ui/search.ts', 'Remembered'), ['mode', 'regex', 'caseSensitive', 'wholeWord']);
    // Окно расширений Claude Code помнит вкладку, область и переключатели поиска.
    assert.deepEqual(fields('claude-extensions/ui/extensions.ts', 'Remembered'), ['tab', 'view', 'regex', 'caseSensitive']);

    const keys = covered.filter((s) => s.plugin === 'trackers').flatMap((s) => [...s.text.matchAll(/prefs\.write\(\s*([^,]+),/g)].map((m) => (m[1] ?? '').trim()));
    const allowed = ["'cyborg.tasks.assigned'", "'cyborg.tasks.sort'", 'this.labelsKey(this.labelsProject)', 'FILTER_KEY', 'SORT_KEY'];
    assert.ok(keys.length >= 5, 'вызовы prefs.write не найдены');
    assert.deepEqual(keys.filter((k) => !allowed.includes(k)), []);
    assert.match(text('trackers/ui/mrs.ts'), /const FILTER_KEY = 'cyborg\.mrs\.filter';\nconst SORT_KEY = 'cyborg\.mrs\.sort';/);
  });

  it('главные части пишут только настройки проектов и плагинов, хуки и файлы событий агента, одобрения запуска, правку Markdown, глобальный CLAUDE.md, номера дочерних и избранных разговоров, включённость встроенных модов, зеркало настроек, токен Claude, буфер обмена, кнопки и промпты, хабы и статистику вызовов, состояние паспорта; удаляют свои временные файлы запуска', () => {
    assert.deepEqual(writers(covered), [
      // builtin-plugins.json в данных плагина: какие встроенные моды Claude Code выключил человек.
      'agent-claude-code/builtin.ts',
      // ~/.claude/CLAUDE.md: только этот файл и только после подтверждения человека в диалоге ядра на каждое сохранение (FR-CH-3031).
      'agent-claude-code/claude-md.ts',
      'agent-claude-code/history.ts',
      'agent-claude-code/index.ts',
      // extensions-usage.json в данных плагина: счётчики вызовов скиллов и инструментов по файлам журналов, чтобы не читать их заново.
      'claude-extensions/extensions-usage.ts',
      // hubs.json в данных плагина (список хабов), сам каталог данных как нейтральный cwd для claude, высота окна в состоянии воркспейса.
      'claude-extensions/index.ts',
      // Память вида: вкладка, область, переключатели поиска (поля проверены выше).
      'claude-extensions/ui/extensions.ts',
      // Одобрения консольных действий в данных плагина: только sha256 одобренных текстов (FR-22015, FR-22017).
      'command-buttons/action-approvals.ts',
      // Только создание своего каталога данных перед «показать файл кнопок».
      'command-buttons/index.ts',
      // commands.json и prompts.json в данных плагина: кнопки и промпты, написанные человеком или сессией по его просьбе.
      'command-buttons/stores.ts',
      // Только буфер обмена (files.copy из меню строки дерева).
      'files/actions-host.ts',
      // Состояние паспорта в .cyborg репозитория: исходы проверки, подтверждения и «не нужно»; задач и MR в нём нет.
      'project-passport/files.ts',
      'projects/index.ts',
      // .cyborg/project.json репозитория: имя, описание, настройки трекеров, команды и действия.
      'projects/project-file.ts',
      'remote-sessions/index.ts',
      'remote-sessions/mirror-store.ts',
      'remote-sessions/token.ts',
      'search/ui/search.ts',
      'session-notifications/index.ts',
      // builtin-plugins.json в данных плагина, то же, что у agent-claude-code.
      'sessions/builtin.ts',
      'sessions/child-sessions.ts',
      // session-favorites.json: номера разговоров, отмеченных человеком, по проектам; задач и MR в нём нет.
      'sessions/session-favorites.ts',
      'sessions/ui/view-memory.ts',
      'sessions/view-bridge.ts',
      'trackers/index.ts',
      'trackers/ui/prefs.ts',
      'viewer/index.ts',
      // Только удаление своих временных каталогов с файлом окружения запуска (по сроку и при выгрузке).
      'viewer/run-host.ts',
      'viewer/write-file.ts',
    ]);
    assert.deepEqual(writers(sample("await ctx.os.fs.writeText('labels.json', x)", 'labels.ts')), ['sample/labels.ts'], 'проверка видит новую запись');
  });
});

describe('диалоги названы для программ чтения с экрана (FR-10010)', () => {
  // Окно диалога строит ядро и ставит ему `aria-label` из заголовка (cyborg-harness, electron/src/window-layer.ts). Заголовок даёт плагин.
  it('своих <dialog> у плагинов нет, у каждого модального вида есть заголовок: в манифесте или в каждом открытии', () => {
    assert.deepEqual(matches(sources, OWN_DIALOG), []);
    let modals = 0;
    const unnamed: string[] = [];
    for (const p of plugins) {
      const manifest = JSON.parse(readFileSync(path.join(p.dir, 'manifest.json'), 'utf8')) as { ui?: { views?: Record<string, { area?: string; title?: string }> } };
      for (const [name, view] of Object.entries(manifest.ui?.views ?? {})) {
        if (view.area !== 'modal') continue;
        modals++;
        if (view.title) continue;
        const opens = sources.filter((s) => s.plugin === p.id).flatMap((s) => [...s.text.matchAll(new RegExp(`\\.modal\\(\\s*'${name}'([^)]*)`, 'g'))].map((m) => m[1] ?? ''));
        if (opens.length === 0 || !opens.every((args) => /\btitle\b/.test(args))) unnamed.push(`${p.id}/${name}`);
      }
    }
    assert.ok(modals >= 8, 'модальные виды не найдены');
    assert.deepEqual(unnamed, []);
  });
});

describe('вопросы человеку - диалогом ядра', () => {
  // Синхронные alert и confirm ai-cyborg в кадре вида не работают (parity/ai-cyborg-tests.json, раздел other).
  it('вызовов alert и confirm в видах нет', () => {
    const native = /(?<![.\w])(alert|confirm)\(|\bwindow\.(alert|confirm)\(/g;
    const views = sources.filter((s) => s.file.startsWith('ui/') || s.file.endsWith('.html'));
    assert.ok(views.length > 20, 'виды не найдены');
    assert.deepEqual(matches(views, native), []);
    assert.equal(matches(sample("if (confirm('?')) window.alert('!')"), native).length, 2);
  });
});

describe('храповик: плагин ходит в ОС только через шлюз ядра', () => {
  it('прямых импортов electron, node:* и модулей Node (fs, path, child_process и прочих) в плагинах ноль', () => {
    assert.deepEqual(directAccess(sources), []);
  });

  it('проверка видит все формы импорта', () => {
    const bad = ["import fs from 'node:fs';", "import { join } from 'path';", "const e = require('electron');", "await import('node:child_process');", "import 'fs/promises';", "export * from 'node:os';"];
    for (const line of bad) assert.equal(directAccess(sample(line)).length, 1, line);
    assert.deepEqual(directAccess(sample("import type { UiContext } from '@cyborg-harness/contracts';\nimport { x } from './path.ts';")), []);
  });
});
