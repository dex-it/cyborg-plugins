// Кнопки от модели целиком (M-18, FR-12007, FR-12008, переопределённый сценарий S4): настоящие `next-actions`, `sessions` и `agent-claude-code`, вызов инструмента
// по настоящему HTTP сервера MCP, хуки Claude Code - строки в файле событий. Утверждения о снятии кнопок перенесены из src/main/sessions.test.ts ai-cyborg
// (якорь 6fd308f): там кнопки приносил хвост ответа в `Stop`, здесь - вызов инструмента перед `Stop`.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { waitingReason as localReason } from '../../../agents/agent-claude-code/hooks.ts';
import { waitingReason as remoteReason } from '../../remote-sessions/events.ts';
import { TURN_OVER_REASON } from '../delegation.ts';
import { until, type FakeElement } from './dom.ts';
import { rig, settle, type Proc, type Rig } from './kit.ts';
import { mcpOf, type Mcp } from './mcp-kit.ts';
import { mounted, type Mounted } from './ui-kit.ts';

const NEXT_ACTIONS = path.resolve(import.meta.dirname, '..', '..', 'next-actions');
const COMMAND_BUTTONS = path.resolve(import.meta.dirname, '..', '..', '..', 'workbench', 'command-buttons');
const FIXTURE = path.resolve(import.meta.dirname, '..', '..', '..', '..', 'fixtures', 'fake-bin', 'suggest.json');

const withButtons = (): Promise<Rig> => rig({ extra: [NEXT_ACTIONS] });

interface Session {
  readonly r: Rig;
  readonly proc: Proc;
  readonly mcp: Mcp;
  readonly sessionId: string;
  /** Размеры наборов кнопок по порядку изменений, как `session:suggest` ai-cyborg; сообщения о готовности агента набор не меняют. */
  suggests(): number[];
  /** Хуки пишутся в файл событий; возврат - когда агент их прочитал. */
  hooks(...records: object[]): Promise<void>;
  /** Конец хода, в котором модель предложила кнопки: вызов инструмента, его PostToolUse и Stop. */
  turnWithButtons(stop?: object): Promise<void>;
}

const call = (mcp: Mcp, actions: unknown) => mcp.tool('suggest_actions', { actions });
const GO = [{ label: 'Да', text: 'продолжай', submit: true }];
const suggestHook = { hook_event_name: 'PostToolUse', tool_name: 'mcp__cyborg__suggest_actions' };

async function session(r: Rig, existing?: { sessionId: string; proc: Proc }): Promise<Session> {
  const sessionId = existing?.sessionId ?? (await r.sessions.create({ cwd: r.repoA })).sessionId;
  const proc = existing?.proc ?? r.last();
  await r.armed(proc);
  const mcp = await mcpOf(proc);
  let mark = 0;
  const hooks = async (...records: object[]): Promise<void> => {
    for (const record of records) await r.hook(proc, record);
    // Строка с новым cwd даёт только событие каталога: по нему видно, что всё записанное раньше прочитано.
    const cwd = `/mark/${String(++mark)}`;
    await r.hook(proc, { hook_event_name: 'Mark', cwd });
    await until(() => r.events.some((e) => e.change.type === 'cwd' && e.change.cwd === cwd), 'хуки прочитаны');
  };
  return {
    r,
    proc,
    mcp,
    sessionId,
    suggests() {
      const sizes: number[] = [];
      let last = '[]';
      for (const { message } of r.sent) {
        const m = message as { type?: string; sessionId?: string; actions?: unknown[] };
        if (m.type !== 'actions' || m.sessionId !== sessionId || JSON.stringify(m.actions) === last) continue;
        last = JSON.stringify(m.actions);
        sizes.push(m.actions?.length ?? 0);
      }
      return sizes;
    },
    hooks,
    async turnWithButtons(stop = { hook_event_name: 'Stop', last_assistant_message: 'Готово.' }) {
      await call(mcp, GO);
      await hooks(suggestHook, stop);
    },
  };
}

const actionsOf = async (s: Session) => (await s.r.run('sessions.actions', s.sessionId)) as { actions: unknown[]; ready: boolean };

describe('кнопки от модели: появление и снятие (FR-12007, FR-12008)', () => {
  it('инструмент и инструкция есть у сессии; фрагмент изоляции стоит раньше фрагмента кнопок (порядок ai-cyborg, FR-9001)', async () => {
    await using r = await withButtons();
    const s = await session(r);
    assert.ok((await s.mcp.tools()).some((t) => t.name === 'suggest_actions'));
    const prompt = s.proc.args[s.proc.args.indexOf('--append-system-prompt') + 1] ?? '';
    assert.match(prompt, /^В этих репозиториях параллельно работают другие сессии/);
    const buttons = prompt.indexOf('Если после ответа человеку понятны 1-2 следующих шага');
    assert.ok(buttons > 0 && buttons < prompt.indexOf('suggest_actions'));
    r.clean();
  });

  it('кнопки появляются по вызову инструмента; ход без вызова ничего не присылает', async () => {
    await using r = await withButtons();
    const s = await session(r);
    await s.hooks({ hook_event_name: 'Stop', last_assistant_message: 'готово' });
    assert.deepEqual(s.suggests(), []);
    assert.deepEqual(await call(s.mcp, [{ label: 'Тест', text: 'напиши тест', submit: true }]), { text: 'кнопок показано: 1', isError: false });
    await until(() => s.suggests().length === 1, 'кнопки ушли виду');
    assert.deepEqual(await actionsOf(s), { actions: [{ label: 'Тест', text: 'напиши тест', submit: true }], ready: false });
    await s.hooks(suggestHook, { hook_event_name: 'Stop', last_assistant_message: 'Готово.' });
    assert.deepEqual(await actionsOf(s), { actions: [{ label: 'Тест', text: 'напиши тест', submit: true }], ready: true }, 'ход кончился: submit нажмёт Enter');
    assert.deepEqual(s.suggests(), [1]);
    r.clean();
  });

  it('предложение снимается, когда модель снова работает без запроса человека, на запрос и на вопрос; без предложения лишних сообщений нет', async () => {
    await using r = await withButtons();
    const s = await session(r);
    await s.hooks({ hook_event_name: 'PostToolUse' }, { hook_event_name: 'Notification', notification_type: 'permission_prompt' });
    assert.deepEqual(s.suggests(), [], 'предложения не было - снимать нечего');
    await s.turnWithButtons();
    await s.hooks({ hook_event_name: 'Notification', notification_type: 'idle_prompt' });
    assert.deepEqual(s.suggests(), [1], 'idle_prompt повторяет Stop и предложение не снимает');
    await s.hooks({ hook_event_name: 'PostToolUse' }, { hook_event_name: 'PostToolUse' });
    assert.deepEqual(s.suggests(), [1, 0], 'работа модели сняла предложение один раз');
    await s.turnWithButtons();
    await s.hooks({ hook_event_name: 'UserPromptSubmit' }, { hook_event_name: 'PostToolUse' });
    assert.deepEqual(s.suggests(), [1, 0, 1, 0], 'запрос человека снял предложение, повторного снятия нет');
    await s.turnWithButtons();
    await s.hooks({ hook_event_name: 'Notification', notification_type: 'permission_prompt' });
    assert.deepEqual(s.suggests(), [1, 0, 1, 0, 1, 0], 'запрос разрешения снял предложение');
    r.clean();
  });

  it('упавший инструмент после конца хода тоже работа модели: предложение снимается', async () => {
    await using r = await withButtons();
    const s = await session(r);
    await s.turnWithButtons();
    await s.hooks({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash' });
    assert.deepEqual(s.suggests(), [1, 0]);
  });

  it('инструменты фонового субагента предложение не снимают, следующий Stop без кнопок снимает', async () => {
    await using r = await withButtons();
    const s = await session(r);
    const agentTool = { hook_event_name: 'PostToolUse', tool_name: 'Bash', agent_id: 'a8f173bea9820a1e1' };
    await s.turnWithButtons({ hook_event_name: 'Stop', background_tasks: [{}], last_assistant_message: 'Жду ревьюера.' });
    await s.hooks(agentTool, agentTool);
    assert.deepEqual(s.suggests(), [1], 'работа фонового субагента предложение не сняла');
    assert.equal((await actionsOf(s)).ready, false, 'есть фоновая работа: Enter за человека не уходит');
    await s.hooks({ hook_event_name: 'Stop', last_assistant_message: 'Ревью чистое.' });
    assert.deepEqual(s.suggests(), [1, 0], 'новый ответ без кнопок снял предложение прошлого');
    await s.hooks({ hook_event_name: 'Stop', last_assistant_message: 'Ещё ответ.' });
    assert.deepEqual(s.suggests(), [1, 0], 'без предложения лишних сообщений нет');
    r.clean();
  });

  it('инструменты того же хода после вызова кнопки не снимают; новый вызов заменяет набор', async () => {
    await using r = await withButtons();
    const s = await session(r);
    await call(s.mcp, GO);
    await s.hooks(suggestHook, { hook_event_name: 'PostToolUse', tool_name: 'Read' });
    assert.deepEqual(s.suggests(), [1]);
    await call(s.mcp, [{ label: 'Один', text: '1' }, { label: 'Два', text: '2' }]);
    await s.hooks(suggestHook, { hook_event_name: 'Stop' });
    assert.deepEqual((await actionsOf(s)).actions, [{ label: 'Один', text: '1' }, { label: 'Два', text: '2' }]);
  });

  it('затихший конец хода («ждёт» от агента) не вопрос: причина та же у локального и удалённого агента', () => {
    assert.equal(localReason({ hook_event_name: 'Stop' }), TURN_OVER_REASON);
    assert.equal(remoteReason({ hook_event_name: 'Stop' }), TURN_OVER_REASON);
  });
});

// ---------- вид ----------

const bars = (m: Mounted): FakeElement | undefined => m.root.byClass('command-bar')[0];
const buttons = (m: Mounted): FakeElement[] => bars(m)?.byClass('suggested') ?? [];
const labels = (m: Mounted): string[] => buttons(m).map((b) => b.byClass('label')[0]?.textContent ?? '');
const dashed = (m: Mounted): boolean[] => buttons(m).map((b) => b.classList.contains('no-submit'));

/** Вид открыл сессию кнопкой «Новая сессия» (проект из одного репозитория). */
async function opened(r: Rig, m: Mounted): Promise<Session> {
  r.projects.repos = [r.repoA];
  m.root.find('new').fire('click');
  await until(() => m.ui.terms[0]?.opened, 'терминал открыт');
  const sessionId = String((await r.run('sessions.running') as { sessionId: string }[])[0]?.sessionId);
  return session(r, { sessionId, proc: r.last() });
}

describe('кнопки от модели на полосе вида (FR-12008, сценарий S4)', () => {
  it('S4: из четырёх предложений фикстуры - «✦ Отправь» и «✦ Вставь»; «Отправь» шлёт текст и Enter отдельной записью, «Вставь» без Enter; запрос человека убирает полосу', async () => {
    const stop = JSON.parse(await readFile(FIXTURE, 'utf8')) as { last_assistant_message: string };
    const actions = JSON.parse(/\[.*\]/.exec(stop.last_assistant_message)?.[0] ?? '') as unknown[];
    await using r = await withButtons();
    await mounted(r, async (m) => {
      const s = await opened(r, m);
      assert.equal(bars(m), undefined, 'без предложений полосы нет');
      const fits = m.ui.terms[0]?.fits ?? 0;
      await call(s.mcp, actions);
      await until(() => buttons(m).length === 2, 'кнопки на полосе');
      assert.deepEqual(labels(m), ['✦ Отправь', '✦ Вставь'], 'реплика с «!» и третья отброшены');
      assert.ok(bars(m));
      assert.ok((m.ui.terms[0]?.fits ?? 0) > fits, 'терминал пересчитал размер под полосу');
      assert.deepEqual(dashed(m), [true, true], 'ход ещё идёт: Enter за человека не уходит ни у одной');
      await s.hooks(suggestHook, { hook_event_name: 'Stop', last_assistant_message: 'Готово.' });
      await until(() => dashed(m)[0] === false, 'агент ждёт реплики');
      assert.deepEqual(dashed(m), [false, true], 'у отправляющей рамка сплошная, у вставляющей пунктирная');
      const [send, insert] = buttons(m);
      assert.ok(send && insert);
      assert.ok(send.classList.contains('suggested'));
      assert.equal(send.title, 'Предложено моделью\nотправь это\n(нажатие отправит текст с Enter)');
      assert.equal(insert.title, 'Предложено моделью\nвставь это\n(текст вставляется без Enter)');
      assert.equal(send.byClass('reply')[0]?.textContent, 'отправь это', 'реплика видна на кнопке');

      s.proc.writes.length = 0;
      send.click();
      await until(() => s.proc.writes.length === 2, 'текст и Enter дошли до сессии');
      assert.deepEqual(s.proc.writes, ['отправь это', '\r']);
      await until(() => (m.ui.terms[0]?.focused ?? 0) > 0, 'фокус в терминале');
      insert.click();
      await settle(250);
      assert.deepEqual(s.proc.writes, ['отправь это', '\r', 'вставь это'], 'без Enter');

      await s.hooks({ hook_event_name: 'UserPromptSubmit' });
      await until(() => buttons(m).length === 0, 'запрос человека убрал предложения');
      assert.equal(bars(m), undefined);
    });
    r.clean();
  });

  it('перезагрузка окна: вид спрашивает кнопки заново; у вышедшей сессии они недоступны', async () => {
    await using r = await withButtons();
    const first = await session(r);
    await first.turnWithButtons();
    await mounted(r, async (m) => {
      await until(() => buttons(m).length === 1, 'кнопки после открытия вида');
      assert.deepEqual(dashed(m), [false]);
      assert.equal(buttons(m)[0]?.disabled, false);
      first.proc.exit(0);
      await until(() => buttons(m)[0]?.disabled === true, 'сессия вышла - кнопки погасли');
    });
  });

  it('с настоящим набором кнопок: одна полоса, подстановки раскрываются при нажатии, «Сохранить как кнопку…» открывает окно с формой, а файл не меняется', async () => {
    await using r = await rig({ extra: [NEXT_ACTIONS, COMMAND_BUTTONS] });
    await mounted(r, async (m) => {
      const s = await opened(r, m);
      await call(s.mcp, [{ label: 'Пуш', text: 'пуш {branch}', submit: true, description: 'в origin' }, { label: 'Задача', text: 'закрой {task}' }]);
      await s.hooks(suggestHook, { hook_event_name: 'Stop', last_assistant_message: 'Готово.' });
      await until(() => buttons(m).length === 2 && dashed(m)[0] === false, 'кнопки на полосе');
      assert.equal(m.root.byClass('command-bar').length, 1);
      await until(() => bars(m)?.byClass('command-button').at(-1)?.textContent === '⚙', 'настройка набора в конце той же полосы');

      s.proc.writes.length = 0;
      buttons(m)[0]?.click();
      await until(() => bars(m)?.byClass('command-notice')[0]?.textContent === 'Пуш: {branch}: у сессии нет ветки git', 'ветки у каталога без git нет');
      assert.deepEqual(s.proc.writes, []);
      buttons(m)[1]?.click();
      await until(() => bars(m)?.byClass('command-notice')[0]?.textContent === 'Задача: {task}: сессия начата не из задачи', 'задачи нет');
      assert.deepEqual(s.proc.writes, []);
      await r.sessions.setLabels(s.sessionId, { task: { key: 'p1\0jira:ABC-1', title: 'Задача' } });
      buttons(m)[1]?.click();
      await until(() => s.proc.writes.length === 1, 'ключ задачи подставлен, Enter у кнопки без submit нет');
      await settle(250);
      assert.deepEqual(s.proc.writes, ['закрой ABC-1']);

      buttons(m)[0]?.fire('contextmenu', { clientX: 5, clientY: 5 });
      const menu = await m.ui.answer('save');
      assert.deepEqual(menu.kind === 'menu' ? menu.items.map((i) => i.label) : [], ['Сохранить как кнопку…']);
      const modal = await until(() => r.kernel.modalFor('command-buttons', 'buttons'), 'окно «Кнопки»');
      assert.deepEqual((modal.data as { request: unknown }).request, {
        layer: 'global',
        place: 'bar',
        draft: { label: 'Пуш', text: 'пуш {branch}', submit: true, description: 'в origin' },
      });
      const files = (await r.kernel.runOwn('command-buttons', 'command-buttons.commands-load')) as { global?: unknown };
      assert.equal(files.global, undefined, 'до «Сохранить» человека файла нет');
    });
  });
});
