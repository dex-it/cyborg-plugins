// Часть test/claude-md.test.ts ai-cyborg (ai-cyborg#100) без сохранения: ядро приложения не даёт плагинам писать CLAUDE.md (FR-CH-3031), поэтому
// ядро теста получает то же правило защиты. Утверждения о записи ждут решения по этому запрету.
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync, existsSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { PluginContext } from '@cyborg-harness/contracts';
import { startKernel, type InlinePlugin, type TestKernel } from '@cyborg-harness/testing';
import { claudeHome, toolbox } from '@cyborg-plugins/fixtures';
import { claudeMdStore } from '../claude-md.ts';
import { journals, nodeFs, PLUGIN_DIR, until } from './kit.ts';

interface Opened {
  title: string;
  text: string;
  language?: string;
}

/** Ядро с плагином и подставным `cyborg.editor`: `answers` - что «человек» сохраняет по очереди, `null` - закрыл. */
async function rig(options: { env?: Record<string, string>; editor?: boolean } = {}) {
  const box = toolbox();
  const claude = claudeHome();
  const home = realpathSync(claude.dir);
  const opened: Opened[] = [];
  const system: string[] = [];
  const answers: (string | null | (() => string))[] = [];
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
  const kernel: TestKernel = await startKernel({
    plugins: [PLUGIN_DIR, ...(options.editor === false ? [] : [editor])],
    // Правило приложения: `AGENT_FILES` адаптера Electron (cyborg-harness, electron/src/agent-files.ts).
    os: { home, env: { PATH: box.env.PATH ?? '', HOME: home, SHELL: path.join(box.bin, 'shell'), ...options.env }, protectedFiles: [{ path: ['CLAUDE.md'], closed: 'write', label: 'конфигурация агента' }], shell: { openPath: async (p) => void system.push(p), openExternal: async () => undefined } },
  });
  const file = path.join(home, '.claude', 'CLAUDE.md');
  return {
    kernel,
    home,
    file,
    opened,
    system,
    answers,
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

const content = (file: string): string => (existsSync(file) ? readFileSync(file, 'utf8') : '<нет>');

describe('глобальный CLAUDE.md', () => {
  const title = 'Глобальный CLAUDE.md (сохранение недоступно)';

  it('нет файла и каталога - пустой редактор без замечания', async () => {
    await using r = await rig();
    rmSync(path.dirname(r.file), { recursive: true, force: true });
    await r.edit();
    await until('редактор', () => r.opened.length === 1);
    assert.deepEqual(r.opened, [{ title, text: '', language: 'markdown' }]);
    assert.equal(r.kernel.window.dialog, undefined);
    assert.equal(existsSync(r.file), false);
  });

  it('«Сохранить» - отказ с причиной: файл не тронут, набранное не потеряно, записи плагин не пробует', async () => {
    await using r = await rig();
    mkdirSync(path.dirname(r.file), { recursive: true });
    const text = '# Заголовок\n\n- пункт\n```\nкод\n```\n';
    writeFileSync(r.file, text);
    r.answers.push('моя правка');
    await r.edit();
    assert.match(await r.notice(), /не сохранён: ядро не даёт плагинам писать CLAUDE\.md/);
    await until('редактор открыт снова', () => r.opened.length === 2);
    assert.deepEqual(r.opened.map((o) => o.text), [text, 'моя правка']);
    assert.equal(content(r.file), text);
    assert.deepEqual(r.denied(), []);
  });

  it('файл изменился после открытия редактора - отказ называет это, файл не затёрт', async () => {
    await using r = await rig();
    mkdirSync(path.dirname(r.file), { recursive: true });
    writeFileSync(r.file, 'как было при открытии');
    r.answers.push(() => {
      writeFileSync(r.file, 'правка сессии');
      return 'моя правка';
    });
    await r.edit();
    assert.match(await r.notice(), /изменился на диске/);
    assert.equal(content(r.file), 'правка сессии');
  });

  it('файл не читается (каталог на месте файла) - замечание при чтении и отказ при записи', async () => {
    await using r = await rig();
    mkdirSync(r.file, { recursive: true });
    await r.edit();
    assert.match(await r.notice(), /не прочитан/);
    assert.deepEqual(r.opened, []);
    assert.match((await claudeMdStore(nodeFs(), r.home).save('текст', '')).error, /не прочитан/);
  });

  it('символьная ссылка читается и остаётся ссылкой', async () => {
    await using r = await rig();
    const real = path.join(r.home, 'dotfiles', 'CLAUDE.md');
    mkdirSync(path.dirname(real), { recursive: true });
    mkdirSync(path.dirname(r.file), { recursive: true });
    writeFileSync(real, 'было');
    symlinkSync(real, r.file);
    await r.edit();
    await until('редактор', () => r.opened.length === 1);
    assert.equal(r.opened[0]?.text, 'было');
    assert.ok(lstatSync(r.file).isSymbolicLink());
  });

  it('не строка из канала - отказ без записи', async () => {
    using j = journals();
    const store = claudeMdStore(nodeFs(), j.root);
    assert.match((await store.save(42, '')).error, /Некорректная запись/);
    assert.match((await store.save('текст', undefined)).error, /Некорректная запись/);
    assert.equal(existsSync(store.file), false);
  });

  it('CLAUDE_CONFIG_DIR в другом каталоге - сообщение с путём, не тот файл не показывается', async () => {
    await using r = await rig({ env: { CLAUDE_CONFIG_DIR: '/opt/claude/' } });
    await r.edit();
    assert.match(await r.notice(), /CLAUDE_CONFIG_DIR: \/opt\/claude\. /);
    assert.deepEqual(r.opened, []);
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
