// Перенос из test/sessions.test.ts ai-cyborg: файлы убитого приложения убираются при следующем запуске. Расхождение: имя файла - от id сессии, а не от pid
// приложения (подхваченная после перезапуска сессия находит свой файл), поэтому «брошенный» определяется возрастом, а не мёртвым pid.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { rig } from './kit.ts';

const DAY = 24 * 3600_000;

describe('уборка файлов брошенных сессий', () => {
  it('при активации давние события и конфиг MCP удалены, свежие и каталоги остаются', async () => {
    const age = (file: string, days: number): void => {
      const at = new Date(Date.now() - days * DAY);
      utimesSync(file, at, at);
    };
    let dir = '';
    await using r = await rig({
      beforeStart: ({ data }) => {
        dir = path.join(data, 'sessions');
        mkdirSync(path.join(dir, 'old-dir'), { recursive: true });
        for (const [name, days] of [['dead.jsonl', 8], ['dead.mcp.json', 8], ['alive.jsonl', 6], ['alive.mcp.json', 0]] as const) {
          writeFileSync(path.join(dir, name), '{}');
          age(path.join(dir, name), days);
        }
        age(path.join(dir, 'old-dir'), 8);
      },
    });
    await r.agent.facts();
    assert.deepEqual(['dead.jsonl', 'dead.mcp.json', 'alive.jsonl', 'alive.mcp.json', 'old-dir'].map((n) => existsSync(path.join(dir, n))), [false, false, true, true, true]);
  });
});
