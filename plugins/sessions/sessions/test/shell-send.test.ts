// Вкладка обычной оболочки (`agent-shell`) рядом с сессией Claude Code: событий у оболочки нет, поэтому агент своим `send_to_session` в неё не напишет -
// иначе набранное исполнилось бы мимо его запросов разрешения.
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { rig, settle } from './kit.ts';
import { mcpOf } from './mcp-kit.ts';

const SHELL_DIR = path.resolve(import.meta.dirname, '..', '..', '..', 'agents', 'agent-shell');

test('send_to_session не пишет в вкладку оболочки: ни сразу, ни в очередь', async () => {
  await using r = await rig({ extra: [SHELL_DIR] });
  await r.sessions.create({ cwd: r.repoA });
  const claude = r.last();
  await r.armed(claude);
  const mcp = await mcpOf(claude);
  await r.sessions.create({ cwd: r.repoA, agent: 'agent-shell' });
  const shell = r.last();
  assert.deepEqual(shell.args, ['-i', '-l']);
  const listed = JSON.parse((await mcp.tool('list_sessions')).text) as { sessions?: { id: number; self?: boolean }[] } | { id: number; self?: boolean }[];
  const rows = Array.isArray(listed) ? listed : (listed.sessions ?? []);
  const target = rows.find((row) => row.self !== true);
  assert.ok(target, JSON.stringify(listed));
  const sent = await mcp.tool('send_to_session', { id: target.id, message: 'rm -rf .' });
  assert.equal(sent.isError, true);
  assert.match(sent.text, /ещё запускается/);
  await settle();
  assert.deepEqual(shell.writes, []);
});
