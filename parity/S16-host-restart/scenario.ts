// S16 «Перезапуск хоста плагинов»: процесс-хост `sessions` убит; ядро поднимает его заново, процесс claude и вкладка остаются, ввод и события идут дальше.
// Эталон новый: у ai-cyborg хостов плагинов не было.

import { all, rows, sleep, until } from '../player/dom.ts';
import type { Scenario } from '../player/play.ts';

const scenario: Scenario = {
  async play(w) {
    const view = await w.sessionsView();
    await w.statusButton();
    await w.key('CmdOrCtrl+Shift+N');
    const term = await w.ready();
    const restarts = () => w.kernel.journal.filter((e) => e.kind === 'host-down' || e.kind === 'host-restart').map((e) => e.kind);
    w.crashHost('sessions');
    await until('хост поднят заново', () => restarts().includes('host-restart') && w.kernel.active.includes('sessions'));
    await w.kernel.idle();
    await sleep(500);
    const screen = () => w.terms.filter((t) => !t.disposed)[0];
    // Окно без фокуса: «ждёт» виден и на вкладке, и уведомлением - оба идут от перезапущенных плагинов.
    w.setFocus(false);
    screen()?.hooks.input('perm\r');
    await until('ответ после перезапуска', () => screen()?.text.includes('asking permission'));
    await until('уведомление после перезапуска', () => w.notifications.length > 0);
    const state = await until('вкладка ждёт', () => all(view.root, '#strip .tab')[0]?.getAttribute('aria-label')?.includes('ждёт') && all(view.root, '#strip .tab')[0]?.getAttribute('aria-label'));
    const notifications = [...w.notifications];
    const echo = ['fake-claude ready', 'asking permission'].filter((line) => (screen()?.text ?? term.text).includes(line));
    const spawned = w.pty.procs.length;
    // Следующая сессия после перезапуска получает свой номер.
    await w.key('CmdOrCtrl+Shift+N');
    await w.ready(1);
    return {
      хост: restarts(),
      'запусков claude до новой сессии': spawned,
      'процесс жив': w.pty.procs[0]?.exitCode === undefined,
      'вывод на экране после перезапуска': echo,
      вкладка: state,
      уведомления: notifications,
      'вкладки после новой сессии': rows(view.root, '#strip .tab .label'),
    };
  },
};

export default scenario;
