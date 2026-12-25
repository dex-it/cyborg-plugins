import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import type { AgentEvent } from '@cyborg-harness/contracts';
import { translate as remoteTranslate } from '../../../sessions/remote-sessions/events.ts';
import { HOOK_COMMAND, hookSettings, translate, waitAfterStop, waitingReason } from '../hooks.ts';

describe('waitingReason: только ожидание человека, текст по типу события без содержимого ответа', () => {
  it('Stop - ход завершён, ответ Claude в текст не идёт; с фоновой задачей или расписанием - паузы нет', () => {
    assert.equal(waitingReason({ hook_event_name: 'Stop' }), 'Ход завершён, ждёт ответа');
    assert.equal(
      waitingReason({ hook_event_name: 'Stop', last_assistant_message: 'пароль от стенда: hunter2', background_tasks: [], session_crons: [] }),
      'Ход завершён, ждёт ответа',
      'ответ Claude в уведомление не идёт',
    );
    assert.equal(waitingReason({ hook_event_name: 'Stop', background_tasks: [{ id: 't', type: 'subagent', status: 'running' }] }), null, 'пауза до фоновой задачи');
    assert.equal(waitingReason({ hook_event_name: 'Stop', session_crons: [{ id: 'c', schedule: '*/5 * * * *' }] }), null, 'пауза до пробуждения');
  });

  it('Notification: белый список типов, сообщение запроса в текст не идёт', () => {
    assert.equal(waitingReason({ hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' } as never), 'Просит разрешение');
    const byType: Record<string, string> = {
      elicitation_dialog: 'Задаёт вопрос',
      elicitation_url_dialog: 'Задаёт вопрос',
      agent_needs_input: 'Ждёт ответа',
      quota_auto_resume_stale: 'Остановилась на лимите',
      quota_auto_resume_disabled: 'Остановилась на лимите',
    };
    for (const [type, text] of Object.entries(byType)) assert.equal(waitingReason({ hook_event_name: 'Notification', notification_type: type, message: 'секрет' } as never), text, type);
    for (const type of ['idle_prompt', 'auth_success', 'elicitation_complete', 'elicitation_response', 'agent_completed', 'quota_auto_resume_fired', 'plugin_notification', 'unknown_future_type', undefined]) {
      assert.equal(waitingReason({ hook_event_name: 'Notification', ...(type !== undefined && { notification_type: type }), message: 'm' } as never), null, String(type));
    }
    assert.equal(waitingReason({ hook_event_name: 'PostToolUse' }), null);
    assert.equal(waitingReason({ hook_event_name: 'UserPromptSubmit' }), null);
  });
});

describe('translate: событие хука - событие контракта cyborg.agent', () => {
  it('смена cwd идёт перед событием и только когда каталог изменился', () => {
    assert.deepEqual(translate({ hook_event_name: 'PostToolUse', cwd: '/b', tool_name: 'Edit' }, '/a'), [{ type: 'cwd', cwd: '/b' }, { type: 'activity', tool: 'Edit' }]);
    assert.deepEqual(translate({ hook_event_name: 'PostToolUse', cwd: '/a', tool_name: 'Edit' }, '/a'), [{ type: 'activity', tool: 'Edit' }]);
    assert.deepEqual(translate({ hook_event_name: 'PostToolUse', tool_name: 'EnterWorktree', cwd: '/a/.claude/worktrees/x' }, '/a'), [
      { type: 'cwd', cwd: '/a/.claude/worktrees/x' },
      { type: 'activity', tool: 'EnterWorktree' },
    ]);
  });

  it('SessionStart с годным id - session, с негодным (флаг, путь) - ничего, кроме смены cwd', () => {
    assert.deepEqual(translate({ hook_event_name: 'SessionStart', session_id: 'c-1' }, undefined), [{ type: 'session', resumeId: 'c-1' }]);
    for (const id of ['--help me', '--resume', '../x', '']) assert.deepEqual(translate({ hook_event_name: 'SessionStart', session_id: id }, undefined), [], id);
    assert.deepEqual(translate({ hook_event_name: 'SessionStart', cwd: '/w' }, undefined), [{ type: 'cwd', cwd: '/w' }]);
  });

  it('UserPromptSubmit - prompt без текста запроса; Stop - turnEnd с ответом и признаком фона', () => {
    assert.deepEqual(translate({ hook_event_name: 'UserPromptSubmit' }, undefined), [{ type: 'prompt' }]);
    assert.deepEqual(translate({ hook_event_name: 'Stop', last_assistant_message: 'готово', background_tasks: [] }, undefined), [{ type: 'turnEnd', background: false, text: 'готово' }]);
    assert.deepEqual(translate({ hook_event_name: 'Stop', session_crons: [{}] }, undefined), [{ type: 'turnEnd', background: true }]);
    assert.deepEqual(translate({ hook_event_name: 'Stop', background_tasks: [{}] }, undefined), [{ type: 'turnEnd', background: true }]);
  });

  it('Notification: ожидание только по белому списку, остальные типы (idle_prompt) состояния не меняют', () => {
    assert.deepEqual(translate({ hook_event_name: 'Notification', notification_type: 'permission_prompt' }, undefined), [{ type: 'waiting', reason: 'Просит разрешение' }]);
    assert.deepEqual(translate({ hook_event_name: 'Notification', notification_type: 'idle_prompt' }, undefined), []);
  });

  it('PreToolUse главной модели - работа (FR-15005), субагента - нет; так же у удалённой сессии', () => {
    for (const [side, of] of [['локальная', translate], ['на хосте', remoteTranslate]] as const) {
      assert.deepEqual(of({ hook_event_name: 'PreToolUse', tool_name: 'Bash' }, undefined), [{ type: 'activity', tool: 'Bash' }], side);
      assert.deepEqual(of({ hook_event_name: 'PreToolUse', tool_name: 'Bash', agent_id: 'sub-1' }, undefined), [], side);
    }
  });

  it('упавший инструмент (PostToolUseFailure) - работа; инструмент субагента (agent_id) хода главной модели не меняет', () => {
    assert.deepEqual(translate({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash' }, undefined), [{ type: 'activity', tool: 'Bash' }]);
    assert.deepEqual(translate({ hook_event_name: 'PostToolUse', tool_name: 'Bash', agent_id: 'sub-1' }, undefined), []);
    assert.deepEqual(translate({ hook_event_name: 'PostToolUse' }, undefined), [{ type: 'activity' }]);
    assert.deepEqual(translate({ hook_event_name: 'SomethingNew' }, undefined), []);
  });
});

describe('waitAfterStop: «ждёт» после Stop только если сессия молчит', () => {
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('«ждёт» - только если сессия молчит, без фоновой работы и до dispose', async () => {
    const seen: AgentEvent[] = [];
    const quiet = waitAfterStop((e) => seen.push(e), 30);
    quiet.listener({ type: 'turnEnd', background: false });
    await pause(80);
    quiet.listener({ type: 'turnEnd', background: false });
    quiet.listener({ type: 'activity', tool: 'Bash' });
    quiet.listener({ type: 'turnEnd', background: true });
    await pause(80);
    quiet.listener({ type: 'turnEnd', background: false });
    quiet.dispose();
    await pause(80);
    assert.deepEqual(seen, [
      { type: 'turnEnd', background: false },
      { type: 'waiting', reason: 'Ход завершён, ждёт ответа' },
      { type: 'turnEnd', background: false },
      { type: 'activity', tool: 'Bash' },
      { type: 'turnEnd', background: true },
      { type: 'turnEnd', background: false },
    ]);
  });

  it('после Stop «ждёт» объявляется, только если сессия промолчала задержку', async () => {
    const delay = 200;
    const seen: { event: AgentEvent; at: number }[] = [];
    const quiet = waitAfterStop((event) => seen.push({ event, at: Date.now() }), delay);
    const waiting = () => seen.filter((s) => s.event.type === 'waiting');
    quiet.listener({ type: 'turnEnd', background: false });
    quiet.listener({ type: 'activity', tool: 'Bash' });
    await pause(delay + 100);
    assert.deepEqual(waiting(), [], 'ход продолжился - Stop не ожидание');
    const stopped = Date.now();
    quiet.listener({ type: 'turnEnd', background: false });
    await pause(delay + 100);
    assert.deepEqual(waiting().map((s) => s.event), [{ type: 'waiting', reason: 'Ход завершён, ждёт ответа' }]);
    assert.ok((waiting()[0]?.at ?? 0) - stopped >= delay - 5, 'раньше задержки не объявляется');
    quiet.dispose();
  });

  it('событие, не дошедшее до контракта (touch), тоже отменяет отложенное «ждёт»', async () => {
    const seen: AgentEvent[] = [];
    const quiet = waitAfterStop((e) => seen.push(e), 30);
    quiet.listener({ type: 'turnEnd', background: false });
    quiet.touch();
    await pause(80);
    assert.deepEqual(seen, [{ type: 'turnEnd', background: false }]);
    quiet.dispose();
  });

  it('запрос разрешения объявляется сразу, выход сессии (dispose) снимает отложенный Stop', async () => {
    const seen: AgentEvent[] = [];
    const quiet = waitAfterStop((e) => seen.push(e), 30);
    quiet.listener({ type: 'waiting', reason: 'Просит разрешение' });
    assert.deepEqual(seen, [{ type: 'waiting', reason: 'Просит разрешение' }], 'объявляется сразу');
    quiet.listener({ type: 'turnEnd', background: false });
    quiet.dispose();
    await pause(80);
    assert.deepEqual(seen.map((e) => e.type), ['waiting', 'turnEnd']);
  });
});

describe('hookSettings', () => {
  // Утверждение sessions.test.ts ai-cyborg (ai-cyborg#99) без изменений.
  it('хук не запрещает вызов инструмента, когда файл событий недоступен: код 2 у PreToolUse - запрет', () => {
    for (const shell of ['/bin/sh', '/bin/bash']) {
      const run = spawnSync(shell, ['-c', HOOK_COMMAND], { input: '{}', env: { CYBORG_EVENTS: '/nonexistent/cyborg/events.jsonl' } });
      assert.equal(run.status, 0, shell);
    }
  });

  it('хуки на восемь событий, инструменты с matcher *, команда дописывает JSON в файл сессии; без вопроса - только два инструмента поимённо', () => {
    const settings = hookSettings();
    assert.deepEqual(Object.keys(settings.hooks), ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'SubagentStop', 'Stop', 'Notification']);
    for (const [name, entries] of Object.entries(settings.hooks)) {
      const [entry] = entries as { matcher?: string; hooks: { type: string; command: string }[] }[];
      assert.deepEqual(entry?.hooks, [{ type: 'command', command: '{ cat; echo; } >> "$CYBORG_EVENTS" || true' }], name);
      assert.equal(entry?.matcher, name.includes('ToolUse') ? '*' : undefined, name);
    }
    assert.deepEqual(settings.permissions, { allow: ['mcp__cyborg__set_task', 'mcp__cyborg__suggest_actions'], ask: ['mcp__cyborg__close_passport_item', 'mcp__cyborg__add_button', 'mcp__cyborg__update_button', 'mcp__cyborg__disable_button'] });
  });

  it('новый или неизвестный инструмент сервера cyborg без вопроса не работает; у демона SSH-хоста список тот же', async () => {
    const { allow } = hookSettings().permissions;
    // Правила Claude Code для MCP: `mcp__<сервер>` и `mcp__<сервер>__*` разрешают всё, полное имя - один инструмент.
    const allowed = (tool: string) => allow.some((rule) => rule === 'mcp__cyborg' || rule === 'mcp__cyborg__*' || rule === `mcp__cyborg__${tool}`);
    assert.ok(allowed('suggest_actions') && allowed('set_task'));
    for (const tool of ['brand_new_tool', 'open_session', 'send_to_session', 'close_session', 'report_done', 'spawn_agent', 'close_agent', 'list_sessions', 'list_buttons', 'report_passport', 'list_passport_items']) {
      assert.equal(allowed(tool), false, tool);
    }
    for (const rule of allow) assert.match(rule, /^mcp__cyborg__[a-z_]+$/, 'ни целого сервера, ни маски');
    // Адресом, а не статическим import: исходники демона проверяются типами своей сборки.
    const remote = new URL('../../../../companions/agentd/src/main/claude-args.ts', import.meta.url).href;
    const { REMOTE_AUTO_ALLOWED } = (await import(remote)) as { REMOTE_AUTO_ALLOWED: string[] };
    assert.deepEqual(REMOTE_AUTO_ALLOWED, allow);
  });
});
