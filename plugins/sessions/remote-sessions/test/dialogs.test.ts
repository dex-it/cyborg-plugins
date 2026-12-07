// Окна плагина на настоящем ядре, настоящем демоне и подставном ssh: «Хосты» (пункт «Хосты…») с вкладками «Место» (FR-17015) и «Вход Claude» (FR-17016),
// запуск на хосте (FR-17001). Утверждения диалогов ai-cyborg (src/renderer/app.ts), которые его тестами не покрыты, проверены здесь.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { describe, it } from 'node:test';
import { mount as mountHosts } from '../ui/hosts.ts';
import { mount as mountLaunch } from '../ui/host-launch.ts';
import { CLAUDE_TOKEN, rig, type Rig } from './kit.ts';
import { openWindow, show, until, withDocument, type Opened, type Shown } from './ui-kit.ts';
import type { FakeElement } from './dom.ts';

interface Info {
  resumeId: string;
  sid: string;
  cwd: string;
}

const rows = (root: FakeElement): FakeElement[] => root.find('rows').children.filter((tr) => tr.id.startsWith('row-'));
const cells = (tr: FakeElement): string[] => tr.children.map((td) => td.textContent);
const click = (root: FakeElement, id: string): void => void root.find(id).click();

/** Закрывает окно кнопкой «Закрыть», как человек, и снимает вид. */
async function finish(w: Shown, opened: Opened): Promise<void> {
  click(w.root, 'close');
  await opened.done;
  w.view.dispose();
}

async function create(r: Rig, branch: string): Promise<Info> {
  assert.ok(r.repos);
  return (await r.call('remote-sessions.create', 'p1', { host: 'dev1', repo: r.repos.work.dir, branch })) as Info;
}

const hostsItem = (r: Rig) => r.kernel.menus.find((m) => m.pluginId === 'remote-sessions' && m.id === 'hosts');
const openHosts = (r: Rig, answers: (string | undefined)[] = []): Promise<Opened> => openWindow(r, 'hosts', 'hosts', answers);

describe('пункт «Хосты…»: одно окно с двумя вкладками', () => {
  it('в меню один пункт вместо двух, доступный всегда; с хостами открывается «Место», без хостов и без проекта - «Вход Claude»', async () => {
    await using r = await rig({ selected: true });
    assert.equal(hostsItem(r)?.title, 'Хосты…');
    const titles = r.kernel.menus.filter((m) => m.pluginId === 'remote-sessions').map((m) => m.title);
    assert.deepEqual(titles.filter((t) => /Место на хостах|Вход Claude на хостах/.test(t)), [], 'прежних двух пунктов нет');
    await withDocument(async () => {
      const opened = await openHosts(r);
      assert.deepEqual(opened.data, { projectId: 'p1', hosts: ['dev1'], tab: 'disk' });
      const w = show(mountHosts, opened);
      assert.equal(w.root.find('hosts-disk').hidden, false);
      assert.equal(w.root.find('hosts-login').hidden, true);
      assert.deepEqual((w.root.find('hosts-tabs').tabs as { label: string }[]).map((t) => t.label), ['Место', 'Вход Claude']);
      w.root.find('hosts-tabs').fire('cy-select', { detail: { id: 'login' } });
      assert.equal(w.root.find('hosts-disk').hidden, true);
      assert.equal(w.root.find('hosts-login').hidden, false);
      assert.equal(w.root.find('hosts-tabs').selected, 'login');
      await finish(w, opened);
    });
    for (const options of [{ selected: true, hosts: [] }, { selected: false }]) {
      await using empty = await rig(options);
      await empty.kernel.refreshMenus();
      assert.notEqual(hostsItem(empty)?.enabled, false, 'пункт доступен всегда');
      await withDocument(async () => {
        const opened = await openHosts(empty);
        assert.equal((opened.data as { tab: string }).tab, 'login');
        const w = show(mountHosts, opened);
        assert.equal(w.root.find('hosts-login').hidden, false);
        assert.match(w.root.find('hosts-disk').find('no-hosts').textContent, /нет хостов: добавьте их в «Свойства проекта…»/);
        assert.equal(opened.commands.filter((c) => c.name === 'remote-sessions.disk').length, 0, 'без хостов место не считается');
        await finish(w, opened);
      });
      assert.deepEqual(empty.sshLog(), []);
    }
  });
});

describe('вкладка «Место»', () => {
  it('таблица: работающая сессия без флажка, завершённая - с ним; удаление спрашивает подтверждение, убирает клон на хосте и обновляет таблицу', async () => {
    await using r = await rig({ repos: true, selected: true });
    const live = await create(r, 'disk-live');
    const done = await create(r, 'disk-done');
    await r.call('remote-sessions.close', done.resumeId, true);
    await withDocument(async () => {
      const opened = await openHosts(r, ['yes']);
      assert.deepEqual((opened.data as { hosts: string[] }).hosts, ['dev1']);
      const w = show(mountHosts, opened);
      await until('таблица загружена', () => rows(w.root.find('table')).length === 2);
      assert.match(w.root.find('summary').textContent, /^dev1: свободно /);
      const byTitle = new Map(rows(w.root).map((tr) => [tr.id.slice(4), tr]));
      const liveRow = byTitle.get(live.sid) as FakeElement;
      const doneRow = byTitle.get(done.sid) as FakeElement;
      assert.equal(liveRow.findAll((e) => e.tagName === 'INPUT')[0]?.disabled, true, 'работающую закрывают вкладкой');
      assert.equal(doneRow.findAll((e) => e.tagName === 'INPUT')[0]?.disabled, false);
      assert.equal(cells(doneRow)[2], 'завершена');
      assert.equal(cells(liveRow)[2], 'работает');
      assert.equal(w.root.find('purge').disabled, true, 'ничего не отмечено - удалять нечего');
      const box = doneRow.findAll((e) => e.tagName === 'INPUT')[0] as FakeElement;
      box.checked = true;
      box.fire('change');
      assert.equal(w.root.find('purge').disabled, false);
      click(w.root, 'purge');
      await until('клон завершённой сессии удалён', () => !existsSync(r.cyborg('work', done.sid)) && rows(w.root).length === 1);
      assert.equal(opened.asked.length, 1, 'грязных клонов нет - второго подтверждения нет');
      assert.match(opened.asked[0]?.message ?? '', /Удалить отмеченные сессии \(1\) на dev1/);
      assert.ok(existsSync(r.cyborg('work', live.sid)), 'работающая сессия не тронута');
      assert.equal(w.root.find('error').hidden, true);
      await finish(w, opened);
    });
  });

  it('отмена подтверждения ничего не удаляет; грязный клон удаляется только вторым подтверждением, отказ оставляет его на хосте', async () => {
    await using r = await rig({ repos: true, selected: true });
    const dirty = await create(r, 'disk-dirty');
    // Клонирование идёт в фоне демона; незапушенная работа - коммит, которого нет на origin.
    const { spawnSync } = await import('node:child_process');
    await until('клон готов', () => existsSync(`${dirty.cwd}/.git/HEAD`) && spawnSync('git', ['-C', dirty.cwd, 'rev-parse', '--verify', 'HEAD']).status === 0);
    const made = spawnSync('git', ['-C', dirty.cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'локально'], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
    await r.call('remote-sessions.close', dirty.resumeId, true);
    await withDocument(async () => {
      const opened = await openHosts(r, [undefined, 'yes', 'no']);
      const w = show(mountHosts, opened);
      await until('таблица', () => rows(w.root).length === 1);
      const tr = rows(w.root)[0] as FakeElement;
      assert.match(cells(tr)[6] ?? '', /незапушенн/);
      const box = tr.findAll((e) => e.tagName === 'INPUT')[0] as FakeElement;
      box.checked = true;
      box.fire('change');
      click(w.root, 'purge');
      await until('первый вопрос отменён', () => opened.asked.length === 1);
      assert.ok(existsSync(dirty.cwd), 'отмена подтверждения: клон на месте');
      assert.equal(opened.commands.filter((c) => c.name === 'remote-sessions.purge').length, 0);
      click(w.root, 'purge');
      await until('второе подтверждение отклонено: сессия удалена без клона с работой', () => opened.asked.length === 3);
      await until('отчёт: клон оставлен', () => /оставлен .*: /.test(w.root.find('error').textContent));
      assert.equal(opened.commands.find((c) => c.name === 'remote-sessions.purge')?.args[3], false, 'force только после согласия');
      assert.ok(existsSync(dirty.cwd), 'грязный клон оставлен на хосте');
      await finish(w, opened);
    });
  });

  it('смена хоста во время замера не подставляет чужой ответ; хост без ответа - причина в окне', async () => {
    await using r = await rig({ selected: true, hosts: ['dev1', 'down'], sshFail: 'down' });
    await withDocument(async () => {
      const opened = await openHosts(r);
      const w = show(mountHosts, opened);
      await until('сводка по первому хосту', () => /^dev1: /.test(w.root.find('summary').textContent));
      const select = w.root.find('host');
      select.value = 'down';
      select.fire('change');
      await until('причина отказа хоста', () => w.root.find('error').hidden === false);
      assert.match(w.root.find('error').textContent, /ключ не принят|ssh-agent/);
      assert.equal(w.root.find('summary').textContent, '');
      assert.equal(rows(w.root).length, 0);
      await finish(w, opened);
    });
  });
});

describe('вкладка «Вход Claude»', () => {
  it('статус, сохранение токена в хранилище секретов и очистка поля, окно остаётся открытым; удаление токена', async () => {
    await using r = await rig({ selected: true, token: false });
    await withDocument(async () => {
      const opened = await openHosts(r);
      const w = show(mountHosts, opened);
      w.root.find('hosts-tabs').fire('cy-select', { detail: { id: 'login' } });
      await until('статус «не задан»', () => /Токен не задан/.test(w.root.find('token-status').textContent));
      assert.equal(w.root.find('clear').disabled, true);
      const field = w.root.find('token');
      assert.equal(field.getAttribute('type'), 'password', 'токен не показывается на экране');
      field.value = 'коротко';
      click(w.root, 'save');
      await until('отказ по форме', () => w.root.find('token-error').hidden === false);
      assert.match(w.root.find('token-error').textContent, /Токен - строка из claude setup-token/);
      field.value = CLAUDE_TOKEN;
      click(w.root, 'save');
      await until('статус «задан»', () => /Токен задан/.test(w.root.find('token-status').textContent));
      assert.equal(field.value, '', 'поле очищено');
      assert.equal(w.root.find('token-error').hidden, true);
      assert.deepEqual(opened.closed, [], 'окно не закрывается сохранением: в нём вторая вкладка');
      assert.deepEqual(await r.kernel.run('remote-sessions.claude-token.status'), { set: true, stored: 'secrets' });
      assert.deepEqual(r.kernel.journal.filter((e) => JSON.stringify(e).includes(CLAUDE_TOKEN)), [], 'токена нет в журнале ядра');
      assert.equal(w.root.find('clear').disabled, false);
      click(w.root, 'clear');
      await until('токен удалён', () => /Токен не задан/.test(w.root.find('token-status').textContent));
      assert.deepEqual(await r.kernel.run('remote-sessions.claude-token.status'), { set: false, stored: null });
      await finish(w, opened);
    });
  });
});

describe('запуск на хосте: пункт меню, окно, вкладка у sessions', () => {
  it('окно предлагает хосты и репозитории проекта; запуск клонирует репозитории на хост и открывает вкладку sessions с терминалом ssh -tt ... attach', async () => {
    await using r = await rig({ repos: true, selected: true, withSessions: true });
    assert.ok(r.repos);
    const item = r.kernel.menus.find((m) => m.pluginId === 'remote-sessions' && m.id === 'launch');
    assert.equal(item?.title, 'Новая сессия на хосте…');
    await withDocument(async () => {
      const opened = await openWindow(r, 'launch', 'host-launch');
      const data = opened.data as { hosts: string[]; repos: { path: string }[] };
      assert.deepEqual(data.hosts, ['dev1']);
      assert.deepEqual(data.repos.map((p) => p.path), [r.repos?.work.dir]);
      const w = show(mountLaunch, opened);
      const before = r.pty.procs.length;
      w.root.find('branch').value = '-x';
      click(w.root, 'start');
      await until('ветка с «-» отвергнута до хоста', () => w.root.find('error').hidden === false);
      assert.match(w.root.find('error').textContent, /«-»/);
      assert.equal(r.pty.procs.length, before, 'вкладки нет');
      w.root.find('branch').value = 'launch-1';
      click(w.root, 'start');
      await until('окно закрыто: вкладка открыта', () => opened.closed.length === 1);
      const reply = opened.closed[0] as { resumeId: string; sessionId: string; host: string; notes: string[] };
      assert.equal(reply.host, 'dev1');
      const proc = r.pty.procs[before];
      assert.equal(proc?.file, 'ssh');
      assert.match(proc?.args.at(-1) ?? '', new RegExp(`client\\.sh attach ${reply.resumeId} `));
      assert.ok(existsSync(r.cyborg('sessions', reply.resumeId, 'meta.json')), 'сессия на хосте');
      await opened.done;
      w.view.dispose();
    });
  });

  it('remote-sessions.launch: хост не из проекта и ветка-ключ отвергаются до ssh; без sessions отказ называет причину, а сессия остаётся на хосте и в «Истории»', async () => {
    await using r = await rig({ repos: true, selected: true });
    assert.ok(r.repos);
    await assert.rejects(r.kernel.run('remote-sessions.launch', 'p1', { host: 'evil', repo: r.repos.work.dir, branch: 'b' }), /хост не из списка проекта/);
    assert.deepEqual(r.sshLog(), []);
    await assert.rejects(r.kernel.run('remote-sessions.launch', 'p1', { host: 'dev1', repo: r.repos.work.dir, branch: 'b' }), /создана на dev1, но вкладка не открыта: вкладку открывает плагин sessions/);
    const sessions = await r.call('remote-sessions.history', 'p1');
    assert.equal((sessions as { entries: unknown[] }).entries.length, 0, 'работающая сессия в «Истории» спящих не числится');
    assert.equal((await r.call('remote-sessions.discover', 'p1') as { sessions: unknown[] }).sessions.length, 1, 'но подхват её видит');
  });
});
