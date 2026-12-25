// Перенос openablePath из test/term-links.test.ts ai-cyborg. Форму пути проверяет плагин (open-link.ts), а «существует» и «не запускается» - шлюз ядра при `shell.openPath`,
// поэтому утверждения проверяются сквозь команду `sessions.open-path` на настоящем шлюзе: открытое видно по обращению к системной программе открытия.
import assert from 'node:assert/strict';
import { mkdir, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { InlinePlugin } from '@cyborg-harness/testing';
import { rig } from './kit.ts';

// Расширения, открытие которых - запуск программы: LAUNCHERS из src/main/open-path.ts ai-cyborg, весь список.
const LAUNCHERS = [
  ...['app', 'command', 'tool', 'terminal', 'workflow', 'scpt', 'pkg', 'mpkg', 'dmg', 'webloc', 'inetloc', 'fileloc'],
  ...['desktop', 'appimage', 'run', 'sh', 'jar'],
  ...['exe', 'bat', 'cmd', 'com', 'msi', 'scr', 'ps1', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'hta', 'lnk', 'url', 'reg', 'msc', 'cpl'],
];

const sink = () => {
  const opened: string[] = [];
  return { opened, os: { shell: { openPath: async (p: string) => void opened.push(p), openExternal: async () => undefined } } };
};

describe('открытие пути из вывода сессии (openablePath)', () => {
  it('существующий документ и каталог открываются, ~ раскрывается от домашнего', async () => {
    const s = sink();
    await using r = await rig({ os: s.os });
    const shot = path.join(r.repoA, 'shot.png');
    await writeFile(shot, '');
    const dir = path.join(r.home, 'docs');
    await mkdir(dir);
    await writeFile(path.join(r.home, 'home.png'), '');
    await r.run('sessions.open-path', shot);
    await r.run('sessions.open-path', dir);
    await r.run('sessions.open-path', '~/home.png');
    assert.deepEqual(s.opened, await Promise.all([shot, dir, path.join(r.home, 'home.png')].map((p) => realpath(p))));
  });

  // Расхождение с ai-cyborg (пробел, не решение плагина): там открывалось всё неисполняемое. Ядро в области записи плагина (`fs.write: workspace`
  // нужен только ради члена агента `deleteHistory`) открывает одни документы, поэтому каталог репозитория не открывается, а исходник идёт в просмотр (ниже).
  it('в репозитории проекта без плагина просмотра каталог и исходник не открываются: ядро пускает только документ', async () => {
    const s = sink();
    await using r = await rig({ os: s.os });
    const source = path.join(r.repoA, 'a.ts');
    await writeFile(source, '');
    for (const target of [r.repoA, source]) await assert.rejects(r.run('sessions.open-path', target), /открывается только документ/, target);
    assert.deepEqual(s.opened, []);
  });

  it('исходник репозитория идёт во встроенный просмотр, а не в программу системы; каталог, файл вне репозитория и отсутствующий - отказ (FR-10012, FR-10013)', async () => {
    const viewed: unknown[] = [];
    const viewer: InlinePlugin = {
      manifest: { id: 'viewer', version: '1.0.0', engines: { cyborg: '^1' }, commands: { 'viewer.open': { args: ['record'], callers: 'plugins' } } },
      module: {
        activate(ctx) {
          ctx.commands.register('viewer.open', async (request) => {
            const target = (request as { path: string }).path;
            if (!(await stat(target)).isFile()) throw new Error('не файл');
            viewed.push(request);
          });
          return undefined;
        },
      },
    };
    const s = sink();
    await using r = await rig({ os: s.os, extra: [viewer] });
    const source = path.join(r.repoA, 'a.ts');
    const script = path.join(r.repoB, 'b.sh');
    const outside = path.join(r.home, 'c.ts');
    for (const file of [source, script, outside]) await writeFile(file, '');
    await r.run('sessions.open-path', source);
    await r.run('sessions.open-path', script);
    assert.deepEqual(viewed, [{ path: source }, { path: script }]);
    for (const target of [r.repoA, path.join(r.repoA, 'нет.ts')]) await assert.rejects(r.run('sessions.open-path', target), target);
    await assert.rejects(r.run('sessions.open-path', path.join(r.home, 'x.sh')), 'нет такого');
    assert.equal(viewed.length, 2);
    assert.deepEqual(s.opened.filter((p) => p.startsWith(r.repoA) || p.startsWith(r.repoB)), [], 'программа по умолчанию для исходников не запускалась');
  });

  it('нет файла, относительный путь и не строка - отказ с причиной', async () => {
    const s = sink();
    await using r = await rig({ os: s.os });
    await assert.rejects(r.run('sessions.open-path', path.join(r.repoA, 'нет.png')), /нет .*нет\.png/);
    await assert.rejects(r.run('sessions.open-path', 'a/b.png'), /не абсолютный/);
    for (const bad of ['', '/a\nb']) await assert.rejects(r.run('sessions.open-path', bad), /Некорректный путь/, JSON.stringify(bad));
    await assert.rejects(r.run('sessions.open-path', 5), 'не строка не принимается');
    assert.deepEqual(s.opened, []);
  });

  it('исполняемый файл и запускающие расширения не открываются', async () => {
    const s = sink();
    await using r = await rig({ os: s.os });
    const script = path.join(r.repoA, 'run');
    await writeFile(script, '#!/bin/sh\n', { mode: 0o755 });
    await assert.rejects(r.run('sessions.open-path', script), /исполняемый/);
    const desktop = path.join(r.repoA, 'x.desktop');
    await writeFile(desktop, '', { mode: 0o644 });
    await assert.rejects(r.run('sessions.open-path', desktop), /исполняемый/);
    const disguised = path.join(r.repoA, 'shot.png');
    await symlink(desktop, disguised);
    await assert.rejects(r.run('sessions.open-path', disguised), /исполняемый/, 'ссылка с безобидным именем на .desktop');
    for (const ext of LAUNCHERS) {
      const file = path.join(r.repoA, `launcher.${ext}`);
      await writeFile(file, '', { mode: 0o644 });
      await assert.rejects(r.run('sessions.open-path', file), /исполняемый/, ext);
    }
    assert.deepEqual(s.opened, []);
  });
});
