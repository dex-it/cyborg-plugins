// Режимы файлов сессии (ai-cyborg: src/main/events-store.ts, sessions.test.ts): события и конфиг MCP - только владельцу.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { rig } from './kit.ts';

const mode = (file: string): number => statSync(file).mode & 0o777;
const posix = process.platform !== 'win32';

describe('режимы файлов сессии', { skip: !posix && 'режимов POSIX нет' }, () => {
  // Как в ai-cyborg: при umask 000 закрытые права дают только явные режимы.
  let umask = 0;
  before(() => void (umask = process.umask(0)));
  after(() => void process.umask(umask));

  it('новый каталог и файл событий закрыты при umask 000, права держатся после >>', async () => {
    await using t = await rig();
    assert.equal(mode(path.join(t.data, 'sessions')), 0o700);
    const spec = await t.agent.launch({ sessionId: 's2', cwd: t.cwd });
    const events = spec.env.CYBORG_EVENTS as string;
    assert.equal(mode(events), 0o600);
    assert.equal(readFileSync(events, 'utf8'), '');
    t.run(spec, '');
    assert.equal(mode(events), 0o600);
  });

  it('существующий каталог событий сужается до 0700; файл событий, конфиг MCP и настройки хуков - 0600', async () => {
    await using t = await rig({
      beforeStart: ({ data }) => {
        mkdirSync(path.join(data, 'sessions'), { recursive: true });
        chmodSync(path.join(data, 'sessions'), 0o755);
        // Файл событий прошлого запуска, открытый всем: запись сужает и его.
        writeFileSync(path.join(data, 'sessions', 's1.jsonl'), 'старое\n');
        chmodSync(path.join(data, 'sessions', 's1.jsonl'), 0o644);
      },
    });
    assert.equal(mode(path.join(t.data, 'sessions')), 0o700);
    const spec = await t.agent.launch({ sessionId: 's1', cwd: t.cwd, tools: { url: 'http://127.0.0.1:1/mcp', token: 'секрет' } });
    const events = spec.env.CYBORG_EVENTS as string;
    assert.equal(events, path.join(t.data, 'sessions', 's1.jsonl'));
    assert.equal(mode(events), 0o600);
    assert.equal(mode(path.join(t.data, 'sessions', 's1.mcp.json')), 0o600);
    assert.equal(mode(spec.env.CYBORG_SETTINGS as string), 0o600);
    // Хук дописывает в тот же файл: режим не расширяется.
    t.run(spec, '');
    assert.equal(mode(events), 0o600);
  });
});
