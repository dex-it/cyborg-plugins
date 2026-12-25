// S22 «Запуск файла» (FR-18001..FR-18007): предупреждение при первом запуске, одобрение на то же содержимое, пометка после изменения, подмена во время вопроса.
// Окно терминала подставное (`osascript` на macOS, `x-terminal-emulator` на Linux): записывает запуск и выполняет команду.

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { mountViewer } from '../../plugins/code/viewer/ui/lib/viewer-view.ts';
import { codeStub } from '../player/editors.ts';
import { click, one, textOf, until } from '../player/dom.ts';
import type { Scenario } from '../player/play.ts';

const terminal = (shift: string): string => ['#!/bin/sh', 'd=$(dirname "$0")', shift, 'echo | "$@" > "$d/term.out" 2>&1', 'echo run >> "$d/term.runs"', ''].join('\n');

const TITLE = 'Запустить файл в терминале?';

const scenario: Scenario = {
  world: { programs: { osascript: terminal('while [ "$1" = "-e" ]; do shift 2; done'), 'x-terminal-emulator': terminal('shift') } },
  async play(w) {
    const file = path.join(w.repo, 'run.sh');
    writeFileSync(file, 'echo one\n');
    // Кнопка ответа не ждёт, а повторный щелчок при занятом запуске главная часть молча отменяет. Подставной терминал пишет `term.runs` раньше,
    // чем выходит, поэтому перед следующим щелчком прогон ждёт ещё и ответ команды `viewer.run`.
    let reply: Promise<unknown> = Promise.resolve();
    const view = w.mount('viewer', 'main', (root, ctx) => {
      const run = (command: string, ...args: unknown[]): Promise<unknown> => {
        const sent = ctx.commands.run(command, ...args);
        if (command === 'viewer.run') reply = sent.catch(() => undefined);
        return sent;
      };
      return mountViewer(root, { ...ctx, commands: { ...ctx.commands, run } }, codeStub);
    });
    await w.kernel.run('viewer.open', { path: file });
    const button = await until('кнопка запуска', () => {
      const found = view.root.querySelector<HTMLElement>('#run');
      return found && !found.hidden ? found : undefined;
    });
    const label = textOf(button);
    const runs = (): number => (existsSync(w.program('term.runs')) ? readFileSync(w.program('term.runs'), 'utf8').split('\n').filter(Boolean).length : 0);
    const out = (): string => (existsSync(w.program('term.out')) ? readFileSync(w.program('term.out'), 'utf8') : '');
    const spec = (d: { spec: unknown }) => d.spec as { message: string; buttons: { id: string }[] };
    const ran = async (count: number): Promise<string> => {
      await until(`запусков ${count}`, () => runs() >= count);
      await reply;
      const first = out().split('\n')[0] ?? '';
      rmSync(w.program('term.out'));
      return first;
    };

    click(button);
    let ask = await w.dialog(TITLE);
    const warning = { кнопки: spec(ask).buttons.map((b) => b.id), текст: w.normalize(spec(ask).message).split('\n').filter(Boolean) };
    await w.answer(ask, 'run');
    const first = await ran(1);

    click(one(view.root, '#run'));
    const second = await ran(2);
    const asked = w.kernel.window.dialog !== undefined;

    writeFileSync(file, 'echo two\n');
    click(one(view.root, '#run'));
    ask = await w.dialog(TITLE);
    const changed = spec(ask).message.split('\n')[0];
    await w.answer(ask, 'run');
    const third = await ran(3);

    // Подмена, пока человек решает: одобрение содержимого, которого уже нет, не действует.
    writeFileSync(file, 'echo three\n');
    click(one(view.root, '#run'));
    ask = await w.dialog(TITLE);
    writeFileSync(file, 'echo подмена\n');
    await w.answer(ask, 'run');
    const refusal = await w.dialog('Файл не запущен');
    const reason = spec(refusal).message;
    await w.answer(refusal, 'ok');

    return { кнопка: label, предупреждение: warning, 'первый запуск': first, 'второй запуск без вопроса': { вывод: second, спросили: asked }, 'после изменения': { пометка: changed, вывод: third }, подмена: { отказ: reason, запусков: runs() } };
  },
};

export default scenario;
