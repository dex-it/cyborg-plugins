// Инструкция о параллельных сессиях и её скилл: утверждения test/suggestions.test.ts ai-cyborg (якорь 6fd308f). Где фрагмент стоит в системном промпте
// и что без делегирования его нет, проверяют mcp-server.test.ts и builtin.test.ts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PARALLEL_PROMPT, PARALLEL_SKILL } from '../delegate.ts';

describe('инструкция о параллельных сессиях и скилл', () => {
  it('инструкция называет условие делегирования, просит запомнить решение и ведёт к скиллу', () => {
    assert.match(PARALLEL_PROMPT, /независимые части, можно делегировать/);
    assert.match(PARALLEL_PROMPT, /запомни его решение/);
    assert.ok(PARALLEL_PROMPT.includes(`скилл ${PARALLEL_SKILL}`));
  });

  it('скилл, названный в инструкции, лежит в плагине под этим именем и называет все инструменты сессий', () => {
    const [plugin, skill] = PARALLEL_SKILL.split(':') as [string, string];
    const assets = path.join(import.meta.dirname, '..', 'assets');
    assert.equal((JSON.parse(readFileSync(path.join(assets, '.claude-plugin', 'plugin.json'), 'utf8')) as { name: string }).name, plugin);
    const body = readFileSync(path.join(assets, 'skills', skill, 'SKILL.md'), 'utf8');
    assert.match(body, new RegExp(`^---\\nname: ${skill}\\ndescription: .+\\n---\\n`));
    for (const tool of ['open_session', 'spawn_agent', 'list_sessions', 'send_to_session', 'close_session', 'close_agent', 'report_done']) assert.ok(body.includes(`\`${tool}\``), tool);
    assert.match(body, /наименее занятую площадку/);
    assert.match(body, /сохрани в постоянную память/);
  });
});
