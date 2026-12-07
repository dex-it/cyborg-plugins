// Сценарий S14 «Кнопка-команда» на настоящих плагинах: `sessions` с видом, `git` и этот плагин; claude подставной, терминал xterm записывающий.
// Набор ai-cyborg после #104 встроенных кнопок не имеет, а слой проекта ждёт файла проекта (#116): те же кнопки лежат в общем файле.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { prepare, rig } from '../../../sessions/sessions/test/kit.ts';
import { mounted } from '../../../sessions/sessions/test/ui-kit.ts';
import type { FakeElement } from '../../../sessions/sessions/test/dom.ts';
import { home, until } from './kit.ts';

const git = path.resolve(home, '../../code/git');
const phrases = [
  { label: 'Сливай', text: 'сливай', submit: true, hotkey: 'F1' },
  { label: 'Сделай PR', text: 'сделай PR', submit: true, hotkey: 'F2' },
  { label: 'Мердж', text: 'открой PR и смерджи', hotkey: 'F3' },
  { label: 'Приберись', text: 'приберись', submit: true, hotkey: 'F4' },
];

const commit = (cwd: string): void => {
  for (const args of [['init', '-q', '-b', 'main'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'c']]) {
    assert.equal(spawnSync('git', args, { cwd }).status, 0);
  }
};

describe('S14: кнопка-команда', () => {
  it('нажатие шлёт фразу с Enter; новая кнопка с {branch} появляется на полосе и шлёт ветку', async () => {
    const shared = await prepare();
    commit(shared.repoA);
    const data = path.join(shared.dataRoot, 'command-buttons');
    await mkdir(data, { recursive: true });
    await writeFile(path.join(data, 'commands.json'), JSON.stringify(phrases));
    try {
      const r = await rig({ shared, extra: [git, home] });
      try {
        await r.kernel.waitForJournal({ kind: 'activated', pluginId: 'command-buttons' });
        await mounted(r, async ({ root }) => {
          await r.run('sessions.create', { cwd: r.repoA });
          const buttons = (): FakeElement[] => root.byClass('command-button');
          const labels = (): string[] => buttons().map((b) => b.textContent);
          const press = (label: string): void => buttons().find((b) => b.textContent === label)!.click();
          const sent = (): string => r.last().writes.join('');

          await until('полоса', () => labels().length === 5);
          assert.deepEqual(labels(), ['Сливай', 'Сделай PR', 'Мердж', 'Приберись', '⚙']);
          press('Сливай');
          await until('«сливай» с Enter', () => sent() === 'сливай\r');
          assert.deepEqual(r.last().writes, ['сливай', '\r'], 'Enter отдельной записью');

          const added = [...phrases, { label: 'Ветка', text: 'ветка {branch}', submit: true }];
          assert.deepEqual(await r.run('command-buttons.commands-save', JSON.stringify(added), 'global'), {});
          await until('кнопка «Ветка»', () => labels().includes('Ветка'));
          assert.deepEqual(labels(), ['Сливай', 'Сделай PR', 'Мердж', 'Приберись', 'Ветка', '⚙']);
          press('Ветка');
          await until('ветка репозитория', () => sent() === 'сливай\rветка main\r');

          await until('сочетания при сессии на экране', () => r.kernel.keybinding('F1')?.command === 'command-buttons.press');
        });
      } finally {
        await r.kernel[Symbol.asyncDispose]();
      }
    } finally {
      await shared.dispose();
    }
  });
});
