// S21 «SSH-сессия» (FR-17003, FR-17004, FR-17005, FR-17007): запуск на хосте, туннель MCP, обрыв связи, восстановление вкладки и подхват после перезапуска приложения.
// «Хост» - временный каталог этой машины: `ssh`, `claude`, `uname`, `script` подставные, демон и туннель `-R` настоящие.

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { mount as mountLaunch } from '../../plugins/sessions/remote-sessions/ui/host-launch.ts';
import { all, click, one, rows, textOf, until } from '../player/dom.ts';
import { connect } from '../player/mcp.ts';
import type { Scenario } from '../player/play.ts';

const TOKEN = `sk-ant-oat01-${'a'.repeat(30)}`;

const scenario: Scenario = {
  world: { ssh: { hosts: ['dev1'], autopickup: true } },
  async play(w) {
    await w.kernel.run('remote-sessions.claude-token.set', TOKEN);
    let view = await w.sessionsView();
    const menu = w.menu('remote-sessions', 'launch');
    await until('окно запуска на хосте', () => w.kernel.window.modal?.view === 'host-launch');
    const dialog = w.mount('remote-sessions', 'host-launch', mountLaunch);
    const branch = one(dialog.root, '#branch') as HTMLElement & { value: string };
    branch.value = 'feature/parity';
    click(one(dialog.root, '#start'));
    await until('окно запуска закрыто', () => {
      const error = textOf(dialog.root.querySelector('#error'));
      assert.equal(error, '', 'запуск на хосте отклонён');
      return w.kernel.window.modal === undefined;
    }, 60_000);
    await menu;
    dialog.dispose();
    const screen = () => w.terms.filter((t) => !t.disposed).at(-1);
    await until('claude на хосте', () => screen()?.text.includes('fake-claude ready'), 40_000);

    const sessions = path.join(w.sshHome, '.cyborg', 'sessions');
    const ids = (): string[] => (existsSync(sessions) ? readdirSync(sessions) : []);
    const sid = ids()[0] ?? '';
    const meta = JSON.parse(readFileSync(path.join(sessions, sid, 'meta.json'), 'utf8')) as { pgid: number };
    const alive = (): boolean => {
      try {
        process.kill(-meta.pgid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const work = path.join(w.sshHome, '.cyborg', 'work', sid, 'repo');
    const launched = { 'сессий на хосте': ids().length, 'ветка клона': w.git(work, 'branch', '--show-current').trim(), вкладки: rows(view.root, '#strip .tab .label') };

    // Туннель MCP: конфиг, который демон записал на хосте, ведёт к серверу приложения.
    const tunnel = async () => connect(path.join(sessions, sid, 'mcp.json'), '').tools();
    const tools = await tunnel();
    const script = path.join(sessions, sid, 'launch.sh');
    const token = (JSON.parse(readFileSync(path.join(sessions, sid, 'mcp.json'), 'utf8')) as { mcpServers: { cyborg: { headers: { Authorization: string } } } }).mcpServers.cyborg.headers.Authorization.split(' ')[1] ?? '';
    const leaked = [script, path.join(sessions, sid, 'meta.json')].some((f) => existsSync(f) && readFileSync(f, 'utf8').includes(token));

    // Обрыв связи вкладки: `ssh` терминала умирает.
    const ssh = () => w.pty.procs.filter((p) => p.args.join(' ').includes('attach')).at(-1);
    const terminal = ssh();
    assert.ok(terminal, `нет терминала ssh: ${w.pty.procs.map((p) => p.args.join(' ')).join(' | ')}`);
    screen()?.hooks.input('до обрыва\r');
    await until('эхо хоста', () => screen()?.text.includes('got: [до обрыва]'));
    terminal.cut();
    const restore = await until('вкладка предлагает восстановить', () => all(view.root, 'cy-button').find((b) => textOf(b) === 'Восстановить'));
    const broken = { 'сессия на хосте жива': alive(), 'пометка вкладки': textOf(restore.previousElementSibling) };

    // Прежний вывод есть и на экране оборванной вкладки: ждать надо новый терминал, иначе ввод уйдёт в старый, пока вид его не заменил, и пропадёт.
    const cut = screen();
    click(restore);
    await until('прежний вывод после восстановления', () => ssh() !== terminal && screen() !== cut && screen()?.text.includes('got: [до обрыва]'), 40_000);
    screen()?.hooks.input('после обрыва\r');
    await until('эхо после восстановления', () => screen()?.text.includes('got: [после обрыва]'));
    const restored = { 'сессий на хосте': ids().length, вкладок: all(view.root, '#strip .tab').length };

    // Перезапуск приложения: сессия на хосте пережила его и подхвачена.
    await w.stop();
    const survived = alive();
    await w.start();
    view = await w.sessionsView();
    await until('вкладка после перезапуска', () => all(view.root, '#strip .tab').length > 0, 40_000);
    await until('вывод после перезапуска', () => screen()?.text.includes('got: [после обрыва]'), 40_000);
    screen()?.hooks.input('после перезапуска\r');
    await until('эхо после перезапуска', () => screen()?.text.includes('got: [после перезапуска]'));
    const picked = { 'сессия пережила выход': survived, 'сессий на хосте': ids().length, вкладок: all(view.root, '#strip .tab').length };

    return { запуск: launched, 'инструменты на хосте': tools, 'токен сессии вне mcp.json': leaked, обрыв: broken, восстановление: restored, подхват: picked };
  },
};

export default scenario;
