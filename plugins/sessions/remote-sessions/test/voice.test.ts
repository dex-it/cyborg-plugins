// Сокет демона и мост микрофона: перенос группы «микрофон: сокет демона и мост Cyborg» из test/mic.test.ts ai-cyborg. Мост MicBridge заменён `Voice` (сокет ядра `ctx.os.socket`
// подменён обычным unix-сервером с той же формой соединения), демон - настоящий `micServer` из companions/agentd. Утверждения те же.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Disposable, SocketConnection, SocketServer } from '@cyborg-harness/contracts';
import { micServer, readLine } from '../../../../companions/agentd/src/agentd/mic.ts';
import { Voice, type FromView, type ToView } from '../voice.ts';

type After = { after: (fn: () => void) => void };
const tmp = (t: After): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cyb-mic-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const listen = (server: net.Server, file: string): Promise<void> => new Promise((resolve) => server.listen(file, () => resolve()));

/** Весь ответ сокета после запроса: первая строка и сырой хвост. */
function ask(file: string, request: string): Promise<{ line: string; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(file);
    const chunks: Buffer[] = [];
    socket.on('connect', () => socket.write(request + '\n'));
    socket.on('data', (c: Buffer) => chunks.push(c));
    socket.on('error', reject);
    socket.on('close', () => {
      const all = Buffer.concat(chunks);
      const nl = all.indexOf(10);
      resolve({ line: all.subarray(0, nl).toString(), rest: all.subarray(nl + 1) });
    });
  });
}

/** Соединение ядра (`SocketConnection`) поверх обычного сокета: те же `onData`, `onClose`, `write`, `end`, `destroy`. */
function wrap(socket: net.Socket): SocketConnection {
  const pending: Uint8Array[] = [];
  const listeners = new Set<(chunk: Uint8Array) => void>();
  socket.on('data', (c: Buffer) => (listeners.size ? [...listeners].forEach((l) => l(c)) : pending.push(c)));
  socket.on('error', () => undefined);
  return {
    onData(listener) {
      listeners.add(listener);
      for (const c of pending.splice(0)) listener(c);
      return { dispose: () => void listeners.delete(listener) } satisfies Disposable;
    },
    onClose(listener) {
      if (socket.destroyed) listener();
      else socket.once('close', listener);
      return { dispose: () => undefined } satisfies Disposable;
    },
    write: (data) => new Promise((resolve) => void socket.write(data, () => resolve())),
    end: (data) => new Promise((resolve) => void (data === undefined ? socket.end(() => resolve()) : socket.end(data, () => resolve()))),
    destroy: () => void socket.destroy(),
  };
}

describe('микрофон: сокет демона и мост Cyborg', () => {
  function chain(t: After, refuse: string | null = null) {
    const dir = tmp(t);
    const posted: ToView[] = [];
    const views: { onMessage?: (m: unknown) => void } = {};
    const voice = new Voice({
      serve: async (handler) => {
        const server = net.createServer((s) => void handler(wrap(s)));
        await listen(server, path.join(dir, 'core.sock'));
        t.after(() => server.close());
        return { path: path.join(dir, 'core.sock'), dispose: () => server.close() } satisfies SocketServer;
      },
      channel: {
        post: async (m) => void posted.push(m as ToView),
        onMessage: (l) => ((views.onMessage = l), { dispose: () => undefined }),
      },
      tab: (sid) => (sid === 'sid-1' ? 'tab-7' : undefined),
      refuse: async () => refuse,
    });
    t.after(() => voice.dispose());
    const fromView = (m: FromView): void => views.onMessage?.(m);
    let target: () => { forward: string; sid: string } | string = () => ({ forward: '', sid: 'sid-1' });
    const sock = path.join(dir, 'mic.sock');
    const server = micServer(() => target());
    t.after(() => server.close());
    return { voice, posted, fromView, sock, server, setTarget: (f: typeof target) => (target = f), dir };
  }

  /** Запуск цепочки: демон гонит запись на сокет ядра, как делает ssh -R. */
  async function up(c: ReturnType<typeof chain>): Promise<void> {
    const path_ = await c.voice.socketPath();
    assert.ok(path_);
    c.setTarget(() => ({ forward: path_, sid: 'sid-1' }));
    await listen(c.server, c.sock);
  }

  it('record: заголовок с sid уходит виду, после ok - PCM от окна; конец записи отпускает окно', async (t) => {
    const c = chain(t);
    await up(c);
    const socket = net.connect(c.sock);
    socket.write('record\n');
    const head = readLine(socket);
    for (let i = 0; i < 100 && !c.posted.length; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(c.posted[0]?.type, 'start');
    assert.equal((c.posted[0] as { stream: number }).stream, 1);
    c.fromView({ type: 'started', stream: 1, refusal: null });
    assert.equal((await head).line, 'ok');
    const pcm = Buffer.from([1, 2, 3, 4]);
    const got = new Promise<Buffer>((resolve) => socket.once('data', resolve));
    c.fromView({ type: 'data', stream: 1, pcm });
    assert.deepEqual(await got, pcm);
    socket.destroy();
    for (let i = 0; i < 50 && c.posted.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(c.posted[1], { type: 'stop', stream: 1 });
  });

  it('отказ окна (вкладка не в фокусе) приходит строкой no с причиной, звука нет', async (t) => {
    const c = chain(t, 'окно Cyborg не в фокусе');
    await up(c);
    const reply = await ask(c.sock, 'record');
    assert.equal(reply.line, 'no окно Cyborg не в фокусе');
    assert.equal(reply.rest.length, 0);
    assert.deepEqual(c.posted, [], 'вид не трогается');
  });

  it('отказ вида приходит строкой no с причиной', async (t) => {
    const c = chain(t);
    await up(c);
    const reply = ask(c.sock, 'record');
    for (let i = 0; i < 100 && !c.posted.length; i++) await new Promise((r) => setTimeout(r, 10));
    c.fromView({ type: 'started', stream: 1, refusal: 'человек не разрешил микрофон' });
    assert.equal((await reply).line, 'no человек не разрешил микрофон');
  });

  it('чужой sid: сессия не открыта в окне, вид не трогается', async (t) => {
    const c = chain(t);
    await up(c);
    c.setTarget(() => ({ forward: path.join(c.dir, 'core.sock'), sid: 'другой' }));
    assert.equal((await ask(c.sock, 'record')).line, 'no сессия не открыта в окне Cyborg');
    assert.deepEqual(c.posted, []);
  });

  it('probe отвечает демон, не будя Cyborg; без туннеля - причина отказа', async (t) => {
    const c = chain(t);
    await up(c);
    assert.equal((await ask(c.sock, 'probe')).line, 'ok');
    assert.deepEqual(c.posted, []);
    c.setTarget(() => 'голосовой ввод выключен');
    assert.equal((await ask(c.sock, 'probe')).line, 'no голосовой ввод выключен');
    assert.equal((await ask(c.sock, 'record')).line, 'no голосовой ввод выключен');
  });

  it('новая запись вытесняет прежнюю: одна запись за раз', async (t) => {
    const c = chain(t);
    await up(c);
    const first = net.connect(c.sock);
    first.write('record\n');
    const firstHead = readLine(first);
    for (let i = 0; i < 100 && !c.posted.length; i++) await new Promise((r) => setTimeout(r, 10));
    c.fromView({ type: 'started', stream: 1, refusal: null });
    await firstHead;
    const closed = new Promise((resolve) => first.on('close', resolve));
    const second = net.connect(c.sock);
    second.write('record\n');
    const secondHead = readLine(second);
    for (let i = 0; i < 100 && c.posted.filter((m) => m.type === 'start').length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    c.fromView({ type: 'started', stream: 2, refusal: null });
    assert.equal((await secondHead).line, 'ok');
    await closed;
    assert.deepEqual(c.posted.filter((m) => m.type === 'stop'), [{ type: 'stop', stream: 1 }]);
    second.destroy();
  });

  it('смена активной вкладки обрывает запись, начатую для другой (keep ai-cyborg)', async (t) => {
    const c = chain(t);
    await up(c);
    const socket = net.connect(c.sock);
    socket.write('record\n');
    const head = readLine(socket);
    for (let i = 0; i < 100 && !c.posted.length; i++) await new Promise((r) => setTimeout(r, 10));
    c.fromView({ type: 'started', stream: 1, refusal: null });
    await head;
    c.voice.onActive('tab-7');
    assert.equal(c.voice.recording, true, 'та же вкладка - запись идёт');
    const closed = new Promise((resolve) => socket.on('close', resolve));
    c.voice.onActive('tab-8');
    await closed;
    assert.equal(c.voice.recording, false);
    assert.deepEqual(c.posted.at(-1), { type: 'stop', stream: 1 });
  });
});
