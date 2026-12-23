// Мод cyborg-ask на подставном API Claude Code: пока форк отвечает, мод спрашивает `/side/alive`; ответ 410 прерывает форк, и ответ не отправляется.
// У ai-cyborg мод тестом не покрыт; живой форк с signal проверяется только в Claude Code.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { until } from './dom.ts';

type Start = ($: unknown, e: unknown, next: (e: unknown) => unknown) => Promise<unknown>;

async function register(): Promise<Start> {
  const dir = await mkdtemp(path.join(tmpdir(), 'cyborg-ask-'));
  const file = path.join(dir, 'ask.ts');
  await writeFile(file, await readFile(new URL('../assets/mods/cyborg-ask/hooks/ask.ts.txt', import.meta.url), 'utf8'));
  const mod = (await import(pathToFileURL(file).href)) as { register: (on: (event: string, handler: Start) => void) => void };
  await rm(dir, { recursive: true, force: true });
  let start: Start | undefined;
  mod.register((_event, handler) => (start = handler));
  return start as Start;
}

async function run(aliveStatus: number): Promise<{ calls: string[]; aborted: boolean }> {
  const calls: string[] = [];
  const state = { now: 0, aborted: false, asked: false };
  let tick: (() => Promise<void>) | undefined;
  let answer: ((result: unknown) => void) | undefined;
  const $ = {
    env: { get: async (name: string) => (name === 'CYBORG_EVENTS' ? '/s/1.jsonl' : 'токен') },
    fs: { read: async () => JSON.stringify({ mcpServers: { cyborg: { url: 'http://127.0.0.1:1/mcp' } } }) },
    clock: { now: async () => state.now, every: (_ms: number, f: () => Promise<void>) => void (tick = f) },
    http: {
      fetch: async (url: string) => {
        const route = url.slice(url.lastIndexOf('/') + 1);
        calls.push(route);
        if (route === 'alive') return { status: aliveStatus };
        if (route !== 'next' || state.asked) return { status: 204 };
        state.asked = true;
        return { status: 200, text: JSON.stringify({ id: 'q1', prompt: 'что это?' }) };
      },
    },
    model: {
      fork: (_input: unknown, options: { signal: AbortSignal }) =>
        new Promise((resolve) => {
          answer = resolve;
          options.signal.addEventListener('abort', () => {
            state.aborted = true;
            resolve({ isAnswered: false, reason: 'aborted' });
          });
        }),
    },
  };
  await (await register())($, {}, (e) => e);
  const forking = tick!();
  await until(() => answer !== undefined, 'форк идёт');
  await tick!();
  assert.equal(calls.includes('alive'), false, 'раньше секунды не спрашивает');
  state.now = 2_000;
  await tick!();
  if (!state.aborted) answer!({ isAnswered: true, text: 'ответ' });
  await forking;
  return { calls, aborted: state.aborted };
}

describe('мод cyborg-ask', () => {
  it('вопрос снят (410) - форк прерван, ответ не отправляется', async () => {
    const { calls, aborted } = await run(410);
    assert.equal(aborted, true);
    assert.deepEqual(calls, ['next', 'alive']);
  });

  it('пока ответ нужен (204) и на сервере без маршрута (404) форк идёт, ответ отправлен', async () => {
    for (const status of [204, 404]) {
      const { calls, aborted } = await run(status);
      assert.equal(aborted, false);
      assert.deepEqual(calls, ['next', 'alive', 'answer']);
    }
  });
});
