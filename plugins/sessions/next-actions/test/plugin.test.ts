// Плагин на настоящем ядре: состав, права, два контракта. Показ и снятие кнопок - у потребителя: plugins/sessions/sessions/test/next-actions.test.ts.
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { AgentTool, PluginContext, Remote, SessionPrompt } from '@cyborg-harness/contracts';
import { checkPlugin } from '@cyborg-harness/core/plugin-check';
import { startKernel, type InlinePlugin } from '@cyborg-harness/testing';
import { SUGGEST_PROMPT, SUGGEST_TOOL } from '../suggestions.ts';

const home = path.resolve(import.meta.dirname, '..');

/** Потребитель обоих контрактов, как `sessions`. */
async function consumer(): Promise<{ tool: Remote<AgentTool>; prompt: Remote<SessionPrompt>; [Symbol.asyncDispose](): Promise<void> }> {
  let ctx: PluginContext | undefined;
  const plugin: InlinePlugin = {
    manifest: { id: 'sessions', version: '1.0.0', engines: { cyborg: '^1' }, consumes: { 'cyborg.agent-tool': '^1', 'cyborg.session-prompt': '^1' } },
    module: {
      activate(c) {
        ctx = c;
        return undefined;
      },
    },
  };
  const kernel = await startKernel({ plugins: [home, plugin] });
  await kernel.waitForJournal({ kind: 'activated', pluginId: 'next-actions' });
  await kernel.waitForJournal({ kind: 'activated', pluginId: 'sessions' });
  const tool = ctx?.contracts.all('cyborg.agent-tool', 1)[0]?.impl;
  const prompt = ctx?.contracts.all('cyborg.session-prompt', 1)[0]?.impl;
  assert.ok(tool && prompt);
  return { tool, prompt, [Symbol.asyncDispose]: () => kernel[Symbol.asyncDispose]() };
}

describe('плагин next-actions', () => {
  it('проверка состава: манифест, файлы, правило импортов - без замечаний, прав не просит', async () => {
    const report = await checkPlugin(home, { ignore: ['dist'] });
    assert.deepEqual(report.problems, []);
    assert.deepEqual(report.permissions, []);
  });

  it('инструмент один, имя годится для MCP, схема - объект; фрагмент промпта называет его же', async () => {
    await using c = await consumer();
    const specs = await c.tool.tools();
    assert.deepEqual(specs.map((s) => s.name), [SUGGEST_TOOL]);
    assert.match(SUGGEST_TOOL, /^[A-Za-z0-9_-]{1,64}$/);
    assert.equal(specs[0]?.inputSchema.type, 'object');
    assert.equal(await c.prompt.fragment(), SUGGEST_PROMPT);
    assert.ok(SUGGEST_PROMPT.includes(SUGGEST_TOOL));
  });

  it('вызов отдаёт проверенные кнопки; не тот аргумент или чужое имя - ошибка инструмента, а не исключение', async () => {
    await using c = await consumer();
    const session = { sessionId: 's1' };
    const answer = await c.tool.call(SUGGEST_TOOL, { actions: [{ label: 'Тест', text: 'напиши тест', submit: true }, { label: 'Оболочка', text: '!ls' }] }, session);
    assert.deepEqual(answer, { text: '✦ Дальше: «Тест»', actions: [{ label: 'Тест', text: 'напиши тест', submit: true }] });
    // Строка для терминала: принятые подписи без разметки и управляющих символов.
    const two = await c.tool.call(SUGGEST_TOOL, { actions: [{ label: 'a*b_c', text: 'a' }, { label: 'Ревью', text: 'b' }] }, session);
    assert.equal(two.text, '✦ Дальше: «a*b_c», «Ревью»');
    assert.doesNotMatch(two.text, /[\u0000-\u001f\u007f-\u009f]/);
    assert.deepEqual(await c.tool.call(SUGGEST_TOOL, { actions: [] }, session), { text: 'кнопок нет: ни одна запись не прошла проверку', actions: [] });
    for (const input of [undefined, null, 5, [], {}, { actions: 'строка' }]) assert.equal((await c.tool.call(SUGGEST_TOOL, input, session)).isError, true, JSON.stringify(input));
    assert.equal((await c.tool.call('другой', { actions: [] }, session)).isError, true);
  });

  it('удалённая сессия получает ту же инструкцию первой (как SUGGEST_PROMPT в ai-cyborg) и разрешение на этот инструмент', async () => {
    // Адресом, а не статическим import: исходники демона - копия ai-cyborg и проверяются типами своей сборки, а не этим плагином.
    const remote = new URL('../../../../companions/agentd/src/main/claude-args.ts', import.meta.url).href;
    const { REMOTE_SUGGEST_ALLOW, REMOTE_SUGGEST_PROMPT, REMOTE_SYSTEM_PROMPT } = (await import(remote)) as Record<string, string>;
    assert.ok(REMOTE_SYSTEM_PROMPT);
    assert.equal(REMOTE_SUGGEST_PROMPT, SUGGEST_PROMPT);
    assert.ok(REMOTE_SYSTEM_PROMPT.startsWith(`${SUGGEST_PROMPT}\n\n`));
    assert.doesNotMatch(REMOTE_SYSTEM_PROMPT, /cyborg-buttons/);
    assert.equal(REMOTE_SUGGEST_ALLOW, `mcp__cyborg__${SUGGEST_TOOL}`);
  });
});
