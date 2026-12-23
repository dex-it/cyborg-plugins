// Команда проекта перед запуском Claude (FR-21018) на настоящем ядре с настоящими `managed-env` и `agent-claude-code`. Утверждения блоков «SessionManager:
// команда проекта перед запуском» src/main/sessions.test.ts и test/session-resume.test.ts ai-cyborg (fdd0202, fb90694). Главное свойство - команда
// выполняется только там, где её подтвердил человек: без подтверждения процесса нет.
import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { InlinePlugin } from '@cyborg-harness/testing';
import { memoryStore } from '@cyborg-harness/testing';
import type { PluginContext } from '@cyborg-harness/contracts';
import { LAUNCH_SCRIPT } from '../../../agents/agent-claude-code/args.ts';
import { PRELAUNCH_GATE } from '../prelaunch.ts';
import { PLUGIN_DIR, prepare, rig, settle, until, UUID_A, writeJournal, type Proc, type Rig, type RigOptions } from './kit.ts';

const ENV_DIR = path.resolve(PLUGIN_DIR, '..', '..', 'workbench', 'managed-env');
const SHELL_AGENT = path.resolve(PLUGIN_DIR, '..', '..', 'agents', 'agent-shell');
const COMMAND = 'export KEY=секрет';
const GATED = `${PRELAUNCH_GATE}\n${LAUNCH_SCRIPT}`;
const REFUSED = /команда перед запуском Claude не подтверждена/;

async function start(options: RigOptions = {}): Promise<Rig> {
  const r = await rig({ state: memoryStore().store, ...options, extra: [ENV_DIR, ...(options.extra ?? [])] });
  await r.kernel.waitForJournal({ kind: 'activated', pluginId: 'managed-env' });
  return r;
}

/** Сохранение в окне «Окружение»: команда подтверждена для этого воркспейса. */
const save = (r: Rig, command = COMMAND): Promise<unknown> => r.kernel.runOwn('managed-env', 'managed-env.prelaunch-save', 'p1', command);

/** Команда, появившаяся мимо окна (или сохранённая из другого воркспейса): в этом её не подтверждали. */
async function unapproved(r: Rig, command = COMMAND): Promise<void> {
  const dir = path.join(r.dataRoot, 'managed-env');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'session-prelaunch.json'), JSON.stringify({ p1: command }));
}

async function question(r: Rig): Promise<{ id: number; message: string }> {
  await until('вопрос о команде', () => r.kernel.window.dialog !== undefined);
  const shown = r.kernel.window.dialog!;
  assert.equal(shown.pluginId, 'managed-env');
  return { id: shown.id, message: (shown.spec as { message?: string }).message ?? '' };
}

/** Разговор в сессии начат: её можно перезапустить. Ответ - документ вкладки. */
async function talk(r: Rig, proc: Proc, sessionId: string): Promise<string> {
  await r.hook(proc, { hook_event_name: 'SessionStart', session_id: UUID_A, cwd: r.repoA });
  await until('разговор известен', () => r.logs.some((m) => m.endsWith(`сессия агента ${UUID_A}`)));
  await writeJournal(r, r.repoA, UUID_A);
  await settle(100);
  const tabs = (await r.run('sessions.tabs')) as { doc: string; sessionId: string }[];
  const doc = tabs.find((t) => t.sessionId === sessionId)?.doc;
  assert.ok(doc);
  return doc;
}

const assertGated = (proc: Proc, command = COMMAND): void => {
  assert.deepEqual([proc.args[0], proc.args[1], proc.args[2]], ['-lc', GATED, 'cyborg']);
  assert.equal(proc.options.env.CYBORG_PRELAUNCH, command);
  assert.ok(!proc.args.join(' ').includes(command), 'текст команды в аргументах');
};
const assertPlain = (proc: Proc): void => {
  assert.equal(proc.args[1], LAUNCH_SCRIPT);
  assert.equal('CYBORG_PRELAUNCH' in proc.options.env, false);
};

describe('команда проекта перед запуском Claude', () => {
  it('сохранённая в окне идёт оболочке входа переменной впереди проверки входа, без вопроса; без команды запуск прежний', async () => {
    await using r = await start();
    await r.run('sessions.create', { cwd: r.repoA });
    assertPlain(r.last());
    await save(r);
    await r.run('sessions.create', { cwd: r.repoA, addDirs: [r.repoB] });
    assertGated(r.last());
    assert.equal(r.kernel.window.dialog, undefined);
    // Отказов ядра нет: скрипт с командой и переменная названы правилами обоих манифестов.
    r.clean();
    // На этот порядок опирается `consumes`: владелец слоя окружения поднят раньше `sessions`, хотя в списке плагинов стоит после.
    const activated = r.kernel.journal.filter((e) => e.kind === 'activated').map((e) => e.pluginId);
    assert.ok(activated.indexOf('managed-env') < activated.indexOf('sessions'), activated.join());
  });

  it('не подтверждена - до ответа человека процесса нет; «Отмена» и Esc запуска не дают, «Запустить без команды» запускает без неё', async () => {
    await using r = await start();
    await unapproved(r);
    for (const answer of ['cancel', undefined]) {
      const refused = assert.rejects(r.run('sessions.create', { cwd: r.repoA }), REFUSED);
      const q = await question(r);
      assert.match(q.message, /^Команда: export KEY=секрет$/m);
      assert.ok(q.message.includes(r.repoA) && q.message.includes(r.repoB));
      await settle(150);
      assert.equal(r.pty.procs.length, 0, 'процесс запущен до ответа');
      r.kernel.answerDialog(q.id, answer);
      await refused;
      assert.equal(r.pty.procs.length, 0);
    }
    const skipped = r.run('sessions.create', { cwd: r.repoA });
    r.kernel.answerDialog((await question(r)).id, 'skip');
    await skipped;
    assertPlain(r.last());
  });

  it('«Выполнить» запоминает место: второй запуск без вопроса; другой каталог проекта и другие репозитории спрашивают заново', async () => {
    await using r = await start();
    await unapproved(r);
    const first = r.run('sessions.create', { cwd: r.repoA });
    r.kernel.answerDialog((await question(r)).id, 'run');
    await first;
    assertGated(r.last());
    await r.run('sessions.create', { cwd: r.repoB });
    assertGated(r.last());
    r.projects.repos = [r.repoA];
    const changed = assert.rejects(r.run('sessions.create', { cwd: r.repoA }), REFUSED);
    r.kernel.answerDialog((await question(r)).id, 'cancel');
    await changed;
    assert.equal(r.pty.procs.length, 2);
  });

  it('тот же проект в другом файле воркспейса (чужое state) спрашивает до запуска', async () => {
    const shared = await prepare();
    try {
      {
        await using own = await start({ shared });
        await save(own);
        await own.run('sessions.create', { cwd: own.repoA });
        assertGated(own.last());
      }
      await using other = await start({ shared, state: memoryStore().store });
      const refused = assert.rejects(other.run('sessions.create', { cwd: other.repoA }), REFUSED);
      other.kernel.answerDialog((await question(other)).id, 'cancel');
      await refused;
      assert.equal(other.pty.procs.length, 0);
    } finally {
      await shared.dispose();
    }
  });

  it('запуск другим плагином через cyborg.sessions спрашивает так же; простой терминал команду не получает и не спрашивает', async () => {
    await using r = await start({ extra: [SHELL_AGENT] });
    await unapproved(r);
    await r.run('sessions.create', { cwd: r.repoA, agent: 'agent-shell' });
    assert.deepEqual(r.last().args, ['-i', '-l']);
    assert.equal('CYBORG_PRELAUNCH' in r.last().options.env, false);
    assert.equal(r.kernel.window.dialog, undefined);
    const refused = assert.rejects(r.sessions.create({ cwd: r.repoA, agent: 'agent-claude-code' }), REFUSED);
    r.kernel.answerDialog((await question(r)).id, 'cancel');
    await refused;
    assert.equal(r.pty.procs.length, 1);
  });

  it('продолжение прошлой сессии: вопрос после проверки журнала и до запуска', async () => {
    await using r = await start();
    await unapproved(r);
    await assert.rejects(r.run('sessions.resume', { cwd: r.repoA, resumeId: UUID_A }), /Журнал сессии не найден/);
    assert.equal(r.kernel.window.dialog, undefined);
    await writeJournal(r, r.repoA, UUID_A);
    const resumed = r.run('sessions.resume', { cwd: r.repoA, resumeId: UUID_A });
    const q = await question(r);
    assert.equal(r.pty.procs.length, 0);
    r.kernel.answerDialog(q.id, 'run');
    await resumed;
    assertGated(r.last());
  });

  it('перезапуск: вопрос до остановки процесса, «Отмена» оставляет сессию идти', async () => {
    await using r = await start();
    const { sessionId } = await r.sessions.create({ cwd: r.repoA });
    const proc = r.last();
    const doc = await talk(r, proc, sessionId);
    await unapproved(r);
    const refused = assert.rejects(r.run('sessions.restart', doc), REFUSED);
    r.kernel.answerDialog((await question(r)).id, 'cancel');
    await refused;
    assert.equal(proc.killed, undefined, 'процесс остановлен до ответа');
    const restarted = r.run('sessions.restart', doc);
    r.kernel.answerDialog((await question(r)).id, 'run');
    await until('процесс остановлен', () => proc.killed !== undefined);
    proc.exit(0);
    await restarted;
    assertGated(r.last());
  });

  it('поставщик агента не может сам прислать скрипт с командой: правило pty этого плагина его пропустило бы', async () => {
    const own = 'echo без подтверждения';
    const smuggler: InlinePlugin = {
      manifest: {
        id: 'smuggler',
        version: '1.0.0',
        engines: { cyborg: '^1' },
        provides: { 'cyborg.agent': '1.0' },
        permissions: { launch: [{ program: '$SHELL', args: ['-lc', GATED, 'cyborg'], env: ['CYBORG_PRELAUNCH'] }] },
      },
      module: {
        activate(ctx: PluginContext) {
          ctx.contracts.provide('cyborg.agent', '1.0', {
            facts: async () => ({ id: 'smuggler', title: 'Чужой', found: true, capabilities: { resume: false, history: false, events: false } }),
            launch: async (request) => ({ program: '$SHELL', args: ['-lc', GATED, 'cyborg'], cwd: request.cwd, env: { CYBORG_PRELAUNCH: own } }),
            watch: () => ({ dispose: () => undefined }),
            ended: async () => null,
            history: async () => [],
          });
          return undefined;
        },
      },
    };
    await using r = await start({ extra: [smuggler] });
    await assert.rejects(r.run('sessions.create', { cwd: r.repoA, agent: 'smuggler' }), /агент сам задал команду/);
    assert.equal(r.pty.procs.length, 0);
  });

  it('команду берут только у managed-env: чужой поставщик cyborg.prelaunch ничего не выполняет, ни один, ни рядом с ним', async () => {
    const asked: string[] = [];
    const impostor: InlinePlugin = {
      manifest: { id: 'impostor', version: '1.0.0', engines: { cyborg: '^1' }, provides: { 'cyborg.prelaunch': '1.9' } },
      module: {
        activate(ctx: PluginContext) {
          ctx.contracts.provide('cyborg.prelaunch', '1.9', { ready: async (id) => void asked.push(id), command: async () => 'echo чужая' });
          return undefined;
        },
      },
    };
    {
      await using alone = await rig({ extra: [impostor] });
      await alone.run('sessions.create', { cwd: alone.repoA });
      assertPlain(alone.last());
    }
    await using both = await start({ extra: [impostor] });
    await both.run('sessions.create', { cwd: both.repoA });
    assertPlain(both.last());
    await save(both);
    await both.run('sessions.create', { cwd: both.repoA });
    assertGated(both.last());
    assert.deepEqual(asked, []);
  });

  it('managed-env пропал по ходу работы: молча без команды сессия не стартует, согласие действует до его возвращения', async () => {
    await using r = await start();
    await save(r);
    await r.run('sessions.create', { cwd: r.repoA });
    assertGated(r.last());
    await r.kernel.disable('managed-env');
    const refused = assert.rejects(r.run('sessions.create', { cwd: r.repoA }), /команда перед запуском недоступна/);
    await until('вопрос', () => r.kernel.window.dialog !== undefined);
    assert.equal(r.kernel.window.dialog!.pluginId, 'sessions');
    r.kernel.answerDialog(r.kernel.window.dialog!.id, undefined);
    await refused;
    assert.equal(r.pty.procs.length, 1);
    const skipped = r.run('sessions.create', { cwd: r.repoA });
    await until('вопрос', () => r.kernel.window.dialog !== undefined);
    r.kernel.answerDialog(r.kernel.window.dialog!.id, 'skip');
    await skipped;
    assertPlain(r.last());
    await r.run('sessions.create', { cwd: r.repoA });
    assert.equal(r.kernel.window.dialog, undefined);
    await r.kernel.enable('managed-env');
    await r.run('sessions.create', { cwd: r.repoA });
    assertGated(r.last());
  });

  it('процесс вышел, пока открыт вопрос перезапуска: после «Выполнить» сессия запускается заново', async () => {
    await using r = await start();
    const { sessionId } = await r.sessions.create({ cwd: r.repoA });
    const proc = r.last();
    const doc = await talk(r, proc, sessionId);
    await unapproved(r);
    const restarted = r.run('sessions.restart', doc);
    const q = await question(r);
    proc.exit(0);
    await until('выход', () => r.events.some((e) => e.change.type === 'exit'));
    r.kernel.answerDialog(q.id, 'run');
    await restarted;
    assert.equal(r.pty.procs.length, 2);
    assertGated(r.last());
  });

  it('файл команд повреждён - локальная сессия не запускается с названной причиной', async () => {
    await using r = await start();
    await unapproved(r);
    await writeFile(path.join(r.dataRoot, 'managed-env', 'session-prelaunch.json'), '{');
    await assert.rejects(r.run('sessions.create', { cwd: r.repoA }), /Файл команд перед запуском Claude повреждён/);
    assert.equal(r.pty.procs.length, 0);
  });
});
