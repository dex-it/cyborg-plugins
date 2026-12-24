// cyborg.agent 1.2 (#115, T-30): `acceptsInput` и `onInput` по файлу хуков, начало запроса в событии `prompt`, название разговора членом `historyFacts`.
// Сценарии доставки целиком проверяет `sessions` (test/mid-turn.test.ts).
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Remote } from '@cyborg-harness/contracts';
import type { AgentExtended } from '@cyborg-plugins/contracts';
import { projectDirName } from '../history.ts';
import { inputGate, MAX_PROMPT, translate } from '../hooks.ts';
import { ID_A, line, rig, until } from './kit.ts';

describe('inputGate: ввод принимается, пока диалогу взяться неоткуда', () => {
  const after = (...hooks: object[]): boolean => {
    const gate = inputGate();
    for (const hook of hooks) gate.note(hook);
    return gate.accepts();
  };
  const start = { hook_event_name: 'SessionStart' };
  const pre = (id: string, agent?: string) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: id, ...(agent !== undefined && { agent_id: agent }) });

  it('до первого хука - нет; сжатие контекста открытый вызов не снимает', () => {
    assert.equal(after(), false);
    assert.equal(after(start), true);
    assert.equal(after(start, pre('t'), { hook_event_name: 'SessionStart', source: 'compact' }), false);
  });

  it('вызов без Post* (отказ, Esc) снимают конец хода и простой, а не UserPromptSubmit', () => {
    assert.equal(after(start, pre('t'), { hook_event_name: 'UserPromptSubmit' }), false);
    assert.equal(after(start, pre('t'), { hook_event_name: 'Stop' }), true);
    assert.equal(after(start, pre('t'), { hook_event_name: 'Notification', notification_type: 'idle_prompt' }), true);
  });

  it('запрос разрешения держит ввод и без вызова', () => {
    assert.equal(after(start, { hook_event_name: 'Notification', notification_type: 'permission_prompt' }), false);
    assert.equal(after(start, { hook_event_name: 'Notification', notification_type: 'auth_success' }), true);
  });

  it('вызов фонового субагента переживает конец хода с фоновыми задачами и снимается его SubagentStop', () => {
    const stop = { hook_event_name: 'Stop', background_tasks: [{ id: 'b' }] };
    assert.equal(after(start, pre('t', 'a'), stop), false);
    assert.equal(after(start, pre('t', 'a'), stop, { hook_event_name: 'SubagentStop', agent_id: 'a' }), true);
  });

  it('prompt несёт начало запроса не длиннее 2000 знаков; PreToolUse и SubagentStop событий не дают', () => {
    assert.deepEqual(translate({ hook_event_name: 'UserPromptSubmit', prompt: 'я'.repeat(MAX_PROMPT + 5) }, undefined), [{ type: 'prompt', text: 'я'.repeat(MAX_PROMPT) }]);
    assert.deepEqual(translate(pre('t'), undefined), []);
    assert.deepEqual(translate({ hook_event_name: 'SubagentStop', agent_id: 'a' }, undefined), []);
  });
});

describe('acceptsInput и onInput на файле сессии', () => {
  it('незапущенная и не начавшаяся - false; значение сразу после подписки и каждая смена; ответ - по только что записанному; ended - false', async () => {
    await using r = await rig();
    assert.equal(await r.agent.acceptsInput?.('i1'), false, 'сессии не было');
    const spec = await r.agent.launch({ sessionId: 'i1', cwd: r.cwd });
    const file = spec.env.CYBORG_EVENTS ?? '';
    assert.equal(await r.agent.acceptsInput?.('i1'), false, 'claude ещё не начал');
    const seen: boolean[] = [];
    const sub = await r.agent.onInput?.('i1', (accepts) => void seen.push(accepts));
    await until('значение после подписки', () => seen.length === 1);
    await appendFile(file, line({ hook_event_name: 'SessionStart' }));
    await until('принимает', () => seen.at(-1) === true);
    await appendFile(file, line({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 't' }));
    assert.equal(await r.agent.acceptsInput?.('i1'), false, 'без ожидания наблюдателя файла');
    await until('о смене сообщено', () => seen.at(-1) === false);
    await appendFile(file, line({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 't' }));
    await until('снова принимает', () => seen.at(-1) === true);
    assert.deepEqual(seen, [false, true, false, true]);
    await r.agent.ended('i1', { code: 0 });
    await until('вышла', () => seen.at(-1) === false);
    assert.equal(await r.agent.acceptsInput?.('i1'), false);
    sub?.dispose();
  });
});

describe('historyFacts: название разговора и первый запрос одной сессии', () => {
  it('custom-title или ai-title и первый набранный запрос; чужой id и каталог без журнала - null', async () => {
    await using r = await rig({ probeRead: ['~/work'] });
    const dir = path.join(r.home, '.claude', 'projects', projectDirName(r.cwd));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `${ID_A}.jsonl`), line({ type: 'user', message: { content: 'исходная задача' } }) + line({ type: 'ai-title', aiTitle: 'Дерево файлов' }));
    const facts = (cwd: string, id: string) => (r.agent as Remote<AgentExtended>).historyFacts!(cwd, id);
    assert.deepEqual(await facts(r.cwd, ID_A), { title: 'Дерево файлов', task: 'исходная задача' });
    assert.equal(await facts(r.cwd, '../x'), null);
    assert.equal(await facts(r.cwd, '44444444-4444-4444-4444-444444444444'), null);
  });
});
