// Перенос test/claude-md.test.ts ai-cyborg (ai-cyborg#100): те же тексты и утверждения; `ClaudeMdStore` заменён хранилищем плагина на настоящем ядре
// (права только на файл).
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
    os: { home, env: { PATH: box.env.PATH ?? '', HOME: home, SHELL: path.join(box.bin, 'shell'), ...options.env } },
  });
  const file = path.join(home, '.claude', 'CLAUDE.md');
  return {
    kernel,
    home,
    file,
    opened,
    answers,
    edit: () => kernel.run('agent-claude-code.claude-md.edit'),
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
  it('нет файла и каталога - пустой редактор без замечания; сохранение создаёт и каталог, и файл', async () => {
    await using r = await rig();
    rmSync(path.dirname(r.file), { recursive: true, force: true });
    r.answers.push('# Правила\n');
    await r.edit();
    await until('записано', () => content(r.file) === '# Правила\n');
    assert.deepEqual(r.opened, [{ title: 'Глобальный CLAUDE.md', text: '', language: 'markdown' }]);
    assert.deepEqual(readdirSync(path.dirname(r.file)).filter((n) => n.includes('CLAUDE')), ['CLAUDE.md']);
    assert.equal(r.kernel.window.dialog, undefined);
  });

  it('текст пишется как есть: многострочный Markdown, пустой текст', async () => {
    await using r = await rig();
    mkdirSync(path.dirname(r.file), { recursive: true });
    writeFileSync(r.file, 'старое');
    const text = '# Заголовок\n\n- пункт\n```\nкод\n```\n';
    r.answers.push(text);
    await r.edit();
    await until('многострочный', () => content(r.file) === text);
    assert.equal(r.opened[0]?.text, 'старое');
    r.answers.push('');
    await until('пустой', async () => {
      await r.edit();
      return content(r.file) === '';
    });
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
  });

  it('файл не читается (каталог на месте файла) - замечание вместо редактора, записи нет', async () => {
    await using r = await rig();
    mkdirSync(r.file, { recursive: true });
    await r.edit();
    assert.match(await r.notice(), /не прочитан/);
    assert.deepEqual(r.opened, []);
    assert.deepEqual(readdirSync(r.file), []);
  });

  it('символьная ссылка остаётся ссылкой: пишется файл, на который она указывает', async () => {
    await using r = await rig();
    const real = path.join(r.home, 'dotfiles', 'CLAUDE.md');
    mkdirSync(path.dirname(real), { recursive: true });
    mkdirSync(path.dirname(r.file), { recursive: true });
    writeFileSync(real, 'было');
    symlinkSync(real, r.file);
    r.answers.push('стало');
    await r.edit();
    await until('записано в цель', () => content(real) === 'стало');
    assert.equal(r.opened[0]?.text, 'было');
    assert.ok(lstatSync(r.file).isSymbolicLink());
    assert.deepEqual(readdirSync(path.dirname(real)), ['CLAUDE.md']);
  });

  it('ссылка в никуда остаётся ссылкой: отказ с причиной вместо редактора', async () => {
    await using r = await rig();
    mkdirSync(path.dirname(r.file), { recursive: true });
    symlinkSync(path.join(r.home, 'нет', 'CLAUDE.md'), r.file);
    await r.edit();
    assert.match(await r.notice(), /не прочитан/);
    assert.deepEqual(r.opened, []);
    assert.ok(lstatSync(r.file).isSymbolicLink());
  });

  it('не строка из канала - отказ без записи', async () => {
    using j = journals();
    const store = claudeMdStore(nodeFs(), j.root);
    assert.match((await store.save(42, '')).error ?? '', /Некорректная запись/);
    assert.match((await store.save('текст', undefined)).error ?? '', /Некорректная запись/);
    assert.equal(existsSync(store.file), false);
  });

  it('CLAUDE_CONFIG_DIR в другом каталоге - сообщение с путём, не тот файл не правится', async () => {
    await using r = await rig({ env: { CLAUDE_CONFIG_DIR: '/opt/claude/' } });
    await r.edit();
    assert.match(await r.notice(), /CLAUDE_CONFIG_DIR: \/opt\/claude\. /);
    assert.deepEqual(r.opened, []);
  });

  it('без редактора - сообщение; «Открыть в системе» без файла говорит, как его создать', async () => {
    await using r = await rig({ editor: false });
    await r.edit();
    assert.match(await r.notice(), /включите плагин viewer/);
    const open = r.kernel.run('agent-claude-code.claude-md.open');
    assert.match(await r.notice(), /работает без глобальных инструкций/);
    await open;
  });
});
