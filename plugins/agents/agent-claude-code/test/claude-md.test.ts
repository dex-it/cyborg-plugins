// Перенос test/claude-md.test.ts ai-cyborg (ai-cyborg#100). Ядро теста получает правила приложения: `CLAUDE.md` плагинам закрыт (FR-CH-3031), а этот файл
// пишется после подтверждения человека (cyborg-harness#293). Расхождения из-за этого: каталог `~/.claude` плагин не создаёт, а по символьной ссылке ядро не пишет.
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync, existsSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { PluginContext } from '@cyborg-harness/contracts';
import type { RelocatedPath } from '@cyborg-harness/core';
import { startKernel, type InlinePlugin, type StartKernelOptions, type TestKernel } from '@cyborg-harness/testing';
import { claudeHome, toolbox } from '@cyborg-plugins/fixtures';
import { claudeMdStore } from '../claude-md.ts';
import { journals, nodeFs, PLUGIN_DIR, until } from './kit.ts';

type ConfirmWriteRequest = Parameters<NonNullable<NonNullable<StartKernelOptions['os']>['confirmedWrite']>['confirm']>[0];

interface Opened {
  title: string;
  text: string;
  language?: string;
}

/**
 * Ядро с плагином и подставным `cyborg.editor`: `answers` - что «человек» сохраняет по очереди, `null` - закрыл; `agree` - его ответы в диалоге ядра
 * о записи (без ответа - «да»); `confirm: false` - приложение без исключения для этого файла.
 */
async function rig(options: { env?: Record<string, string>; editor?: boolean; confirm?: false; relocated?: boolean; managed?: string } = {}) {
  const box = toolbox();
  const claude = claudeHome();
  const home = realpathSync(claude.dir);
  const opened: Opened[] = [];
  const system: string[] = [];
  const answers: (string | null | (() => string))[] = [];
  const agree: boolean[] = [];
  const asked: ConfirmWriteRequest[] = [];
  const confirmedWrite = {
    file: ['.claude', 'CLAUDE.md'],
    confirm: async (request: ConfirmWriteRequest) => {
      asked.push(request);
      return agree.shift() ?? true;
    },
  };
  const editor: InlinePlugin = {
    manifest: { id: 'viewer', version: '1.0.0', engines: { cyborg: '^1' }, provides: { 'cyborg.editor': '1.0' } },
    module: {
      activate(ctx: PluginContext) {
        ctx.contracts.provide('cyborg.editor' as never, '1.0', {
          open: async (request: Opened) => {
            opened.push(request);
            const answer = answers.shift() ?? null;
            return answer === null ? { saved: false } : { saved: true, text: typeof answer === 'function' ? answer() : answer };
          },
        } as never);
        return undefined;
      },
    },
  };
  const relocated = options.relocated ? await adapterRelocated() : undefined;
  // Владелец слоя, как `managed-env`: значение уходит в `env.get`, снимок называет, что задано им.
  const set: Record<string, string> = options.managed === undefined ? {} : { CLAUDE_CONFIG_DIR: options.managed };
  const managed: InlinePlugin = {
    manifest: { id: 'managed-env', version: '1.0.0', engines: { cyborg: '^1' }, permissions: { 'env.layer': true }, provides: { 'cyborg.env': '1.0' } },
    module: {
      async activate(ctx: PluginContext) {
        await ctx.os.envLayer?.set({ set, unset: [] });
        ctx.contracts.provide('cyborg.env' as never, '1.0', { snapshot: async () => ({ set, unset: [], starting: false }) } as never);
        return undefined;
      },
    },
  };
  const kernel: TestKernel = await startKernel({
    plugins: [PLUGIN_DIR, ...(options.editor === false ? [] : [editor]), ...(options.managed === undefined ? [] : [managed])],
    ...(options.managed !== undefined && { load: { bundled: ['agent-claude-code', 'managed-env', 'viewer'] } }),
    // Правило приложения: `AGENT_FILES` адаптера Electron (cyborg-harness, electron/src/agent-files.ts).
    os: { home, env: { PATH: box.env.PATH ?? '', HOME: home, SHELL: path.join(box.bin, 'shell'), ...options.env }, protectedFiles: [{ path: ['CLAUDE.md'], closed: 'write', label: 'конфигурация агента' }], ...(relocated && { relocated }), ...(options.confirm !== false && { confirmedWrite }), shell: { openPath: async (p) => void system.push(p), openExternal: async () => undefined } },
  });
  const file = path.join(home, '.claude', 'CLAUDE.md');
  return {
    kernel,
    home,
    file,
    opened,
    system,
    answers,
    agree,
    asked,
    outcomes: () => kernel.journal.flatMap((e) => (e.kind === 'confirmed-write' ? [e.result] : [])),
    edit: () => kernel.run('agent-claude-code.claude-md.edit'),
    denied: () => kernel.journal.filter((e) => e.kind === 'denied'),
    notice: async (): Promise<string> => {
      const shown = await until('сообщение', () => kernel.window.dialog !== undefined).then(() => kernel.window.dialog!);
      kernel.answerDialog(shown.id, 'ok');
      return (shown.spec as { message?: string }).message ?? '';
    },
    [Symbol.asyncDispose]: async () => {
      await kernel[Symbol.asyncDispose]();
      box[Symbol.dispose]();
      claude[Symbol.dispose]();
    },
  };
}

/** Перенос `~/.claude` переменной `CLAUDE_CONFIG_DIR` - у настоящего адаптера. */
async function adapterRelocated(): Promise<readonly RelocatedPath[]> {
  const file = path.resolve(import.meta.dirname, '../../../../node_modules/@cyborg-harness/electron/dist/src/agent-files.js');
  return ((await import(pathToFileURL(file).href)) as { AGENT_RELOCATED: readonly RelocatedPath[] }).AGENT_RELOCATED;
}

const content = (file: string): string => (existsSync(file) ? readFileSync(file, 'utf8') : '<нет>');

describe('глобальный CLAUDE.md', () => {
  const title = 'Глобальный CLAUDE.md';
  const MARKDOWN = '# Заголовок\n\n- пункт\n```\nкод\n```\n';
  const emptyClaudeDir = (file: string): void => {
    rmSync(path.dirname(file), { recursive: true, force: true });
    mkdirSync(path.dirname(file));
  };

  it('нет файла - пустой редактор без замечания; сохранение спрашивает человека и создаёт файл', async () => {
    await using r = await rig();
    emptyClaudeDir(r.file);
    r.answers.push('# Правила\n');
    await r.edit();
    await until('записано', () => content(r.file) === '# Правила\n');
    assert.deepEqual(r.opened, [{ title, text: '', language: 'markdown' }]);
    assert.deepEqual(readdirSync(path.dirname(r.file)), ['CLAUDE.md']);
    assert.deepEqual(r.asked, [{ pluginId: 'agent-claude-code', path: r.file, text: '# Правила\n' }]);
    assert.equal(r.kernel.window.dialog, undefined);
    assert.deepEqual(r.denied(), []);
  });

  it('CLAUDE_CONFIG_DIR из «Окружения» редактор не переносит: открыт ~/.claude, как у унаследованного окружения', async () => {
    const custom = realpathSync(mkdtempSync(path.join(tmpdir(), 'cyborg-claude-md-')));
    try {
      writeFileSync(path.join(custom, 'CLAUDE.md'), 'из перенесённого каталога');
      await using r = await rig({ managed: custom });
      mkdirSync(path.dirname(r.file), { recursive: true });
      writeFileSync(r.file, 'свой');
      r.answers.push('правка');
      await r.edit();
      await until('записано', () => content(r.file) === 'правка');
      assert.equal(r.opened[0]?.text, 'свой');
      assert.equal(content(path.join(custom, 'CLAUDE.md')), 'из перенесённого каталога');
    } finally {
      rmSync(custom, { recursive: true, force: true });
    }
  });

  it('нет и каталога - пустой редактор; сохранение отказывает с причиной и ничего не создаёт', async () => {
    await using r = await rig();
    rmSync(path.dirname(r.file), { recursive: true, force: true });
    r.answers.push('# Правила\n');
    await r.edit();
    assert.match(await r.notice(), /нет каталога .*\.claude\. Запустите claude/);
    await until('редактор открыт снова', () => r.opened.length === 2);
    assert.deepEqual(r.opened.map((o) => o.text), ['', '# Правила\n']);
    assert.equal(existsSync(path.dirname(r.file)), false);
    assert.deepEqual(r.asked, []);
  });

  it('текст пишется как есть: многострочный Markdown, пустой текст; вопрос - на каждое сохранение', async () => {
    await using r = await rig();
    mkdirSync(path.dirname(r.file), { recursive: true });
    writeFileSync(r.file, 'старое');
    r.answers.push(MARKDOWN);
    await r.edit();
    await until('многострочный', () => content(r.file) === MARKDOWN);
    assert.equal(r.opened[0]?.text, 'старое');
    r.answers.push('');
    await until('пустой', async () => {
      await r.edit();
      return content(r.file) === '';
    });
    // Файл меняется раньше, чем записан исход сохранения.
    await until('оба исхода', () => r.outcomes().length === 2);
    assert.deepEqual(r.asked.map((q) => q.text), [MARKDOWN, '']);
    assert.deepEqual(r.outcomes(), ['written', 'written']);
  });

  it('человек не подтвердил - файл не тронут, набранное не потеряно, следующее сохранение спрашивает снова', async () => {
    await using r = await rig();
    mkdirSync(path.dirname(r.file), { recursive: true });
    writeFileSync(r.file, 'было');
    r.agree.push(false);
    r.answers.push('моя правка', 'моя правка');
    await r.edit();
    assert.match(await r.notice(), /не сохранён: .*не подтвердил запись/);
    await until('записано со второго раза', () => content(r.file) === 'моя правка');
    assert.deepEqual(r.opened.map((o) => o.text), ['было', 'моя правка']);
    assert.deepEqual(r.outcomes(), ['declined', 'written']);
  });

  it('приложение без исключения для этого файла - отказ ядра с причиной, файл не тронут', async () => {
    await using r = await rig({ confirm: false });
    mkdirSync(path.dirname(r.file), { recursive: true });
    writeFileSync(r.file, MARKDOWN);
    r.answers.push('моя правка');
    await r.edit();
    assert.match(await r.notice(), /не сохранён: .*конфигурация агента/);
    await until('редактор открыт снова', () => r.opened.length === 2);
    assert.deepEqual(r.opened.map((o) => o.text), [MARKDOWN, 'моя правка']);
    assert.equal(content(r.file), MARKDOWN);
  });

  it('файл изменился после открытия редактора - отказ, файл не затёрт, набранное не потеряно', async () => {
    await using r = await rig();
    mkdirSync(path.dirname(r.file), { recursive: true });
    writeFileSync(r.file, 'как было при открытии');
    r.answers.push(() => {
      writeFileSync(r.file, 'правка сессии');
      return 'моя правка';
    });
    await r.edit();
    assert.match(await r.notice(), /изменился на диске/);
    await until('редактор открыт снова', () => r.opened.length === 2);
    assert.equal(r.opened[1]?.text, 'моя правка');
    assert.equal(content(r.file), 'правка сессии');
    assert.deepEqual(r.asked, [], 'о заведомо отклонённой записи человека не спрашивают');
  });

  it('файл не читается (каталог на месте файла) - замечание при чтении и отказ при записи', async () => {
    await using r = await rig();
    mkdirSync(r.file, { recursive: true });
    await r.edit();
    assert.match(await r.notice(), /не прочитан/);
    assert.deepEqual(r.opened, []);
    assert.match((await claudeMdStore(nodeFs(), r.home).save('текст', '')).error ?? '', /не прочитан/);
    assert.deepEqual(readdirSync(r.file), []);
  });

  // Расхождение с ai-cyborg (он пишет файл, на который указывает ссылка): ядро по ссылкам не пишет, решение cyborg-harness#293.
  it('символьная ссылка читается и остаётся ссылкой: запись по ней ядро отклоняет, цель не меняется', async () => {
    await using r = await rig();
    const real = path.join(r.home, 'dotfiles', 'CLAUDE.md');
    mkdirSync(path.dirname(real), { recursive: true });
    mkdirSync(path.dirname(r.file), { recursive: true });
    writeFileSync(real, 'было');
    symlinkSync(real, r.file);
    r.answers.push('стало');
    await r.edit();
    assert.match(await r.notice(), /не сохранён: .*символьная ссылка/);
    assert.equal(r.opened[0]?.text, 'было');
    assert.ok(lstatSync(r.file).isSymbolicLink());
    assert.equal(content(real), 'было');
    assert.deepEqual(readdirSync(path.dirname(real)), ['CLAUDE.md']);
    assert.deepEqual(r.asked, []);
  });

  it('ссылка в никуда остаётся ссылкой: отказ с причиной вместо редактора, цель не создаётся', async () => {
    await using r = await rig();
    const target = path.join(r.home, 'нет', 'CLAUDE.md');
    mkdirSync(path.dirname(r.file), { recursive: true });
    symlinkSync(target, r.file);
    await r.edit();
    assert.match(await r.notice(), /не прочитан/);
    assert.deepEqual(r.opened, []);
    assert.ok(lstatSync(r.file).isSymbolicLink());
    assert.equal(existsSync(target), false);
  });

  it('не строка из канала - отказ без записи', async () => {
    using j = journals();
    const store = claudeMdStore(nodeFs(), j.root);
    assert.match((await store.save(42, '')).error ?? '', /Некорректная запись/);
    assert.match((await store.save('текст', undefined)).error ?? '', /Некорректная запись/);
    assert.equal(existsSync(store.file), false);
  });

  it('CLAUDE_CONFIG_DIR: правится и открывается CLAUDE.md из него, запись - после того же подтверждения; ~/.claude/CLAUDE.md не тронут', async () => {
    const custom = realpathSync(mkdtempSync(path.join(tmpdir(), 'cyborg-claude-config-')));
    try {
      const file = path.join(custom, 'CLAUDE.md');
      writeFileSync(file, 'свои правила');
      await using r = await rig({ relocated: true, env: { CLAUDE_CONFIG_DIR: `${custom}//./` } });
      mkdirSync(path.dirname(r.file), { recursive: true });
      writeFileSync(r.file, 'прежние');
      r.answers.push('новые правила');
      await r.edit();
      await until('записано', () => content(file) === 'новые правила');
      assert.equal(r.opened[0]?.text, 'свои правила');
      assert.deepEqual(r.asked, [{ pluginId: 'agent-claude-code', path: file, text: 'новые правила' }]);
      assert.equal(content(r.file), 'прежние');
      await r.kernel.run('agent-claude-code.claude-md.open');
      assert.deepEqual(r.system, [file]);
      assert.deepEqual(r.denied(), []);
    } finally {
      rmSync(custom, { recursive: true, force: true });
    }
  });

  it('CLAUDE_CONFIG_DIR, на который ядро прав не даёт, - сообщение с путём и причиной, не тот файл не показывается', async () => {
    await using r = await rig({ env: { CLAUDE_CONFIG_DIR: '/opt/claude/' } });
    await r.edit();
    assert.match(await r.notice(), /\/opt\/claude\/CLAUDE\.md не прочитан \(PermissionDenied\)\. Каталог задан переменной CLAUDE_CONFIG_DIR/);
    assert.deepEqual(r.opened, []);
  });

  it('относительный CLAUDE_CONFIG_DIR - сообщение: общего файла нет', async () => {
    await using r = await rig({ env: { CLAUDE_CONFIG_DIR: 'conf' } });
    await r.edit();
    assert.match(await r.notice(), /не абсолютным путём \(conf\)/);
    assert.deepEqual(r.opened, []);
    assert.deepEqual(r.denied(), []);
  });

  it('без редактора - сообщение; «Открыть в системе»: нет файла - как быть, есть файл - право чтения хватает', async () => {
    await using r = await rig({ editor: false });
    await r.edit();
    assert.match(await r.notice(), /включите плагин viewer/);
    const missing = r.kernel.run('agent-claude-code.claude-md.open');
    assert.match(await r.notice(), /работает без глобальных инструкций/);
    await missing;
    mkdirSync(path.dirname(r.file), { recursive: true });
    writeFileSync(r.file, 'x');
    await r.kernel.run('agent-claude-code.claude-md.open');
    assert.deepEqual(r.system, [r.file]);
    assert.deepEqual(r.denied(), []);
  });
});
