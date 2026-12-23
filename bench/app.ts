// Запуск приложения для замеров и обращение к окну и кадрам видов по DevTools Protocol. Опрос - раз в 5 мс: проверки
// самого приложения опрашивают реже, и их точности для замеров не хватает.

import { spawn } from 'node:child_process';

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function until<T>(what: string, check: () => Promise<T | undefined | false> | T | undefined | false, ms = 60_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      // Кадр ещё грузится или уже заменён: повторяем до срока.
      last = error;
    }
    if (Date.now() > deadline) throw new Error(`не дождались: ${what}${last instanceof Error ? ` (${last.message})` : ''}`);
    await sleep(5);
  }
}

export interface Session {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  evaluate<T>(expression: string): Promise<T>;
  close(): void;
}

interface Target {
  readonly type: string;
  readonly url: string;
  readonly webSocketDebuggerUrl: string;
}

async function connect(url: string): Promise<Session> {
  const socket = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error(`нет соединения с ${url}`)), { once: true });
  });
  let seq = 0;
  const waiting = new Map<number, (data: { result?: unknown; error?: { message: string } }) => void>();
  socket.addEventListener('message', (message) => {
    const data = JSON.parse(String(message.data)) as { id?: number };
    if (data.id !== undefined) waiting.get(data.id)?.(data as never);
  });
  const send = (method: string, params: Record<string, unknown> = {}): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => reject(new Error(`${method}: нет ответа`)), 30_000);
      waiting.set(id, (data) => {
        clearTimeout(timer);
        waiting.delete(id);
        if (data.error) reject(new Error(`${method}: ${data.error.message}`));
        else resolve(data.result);
      });
      socket.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async <T>(expression: string): Promise<T> => {
    const reply = (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })) as { result: { value: T }; exceptionDetails?: { text: string; exception?: { description?: string } } };
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
    return reply.result.value;
  };
  return { send, evaluate, close: () => socket.close() };
}

export interface Running {
  readonly page: Session;
  /** Кадр вида по адресу; адрес спрашивается у окна, пока кадр не появится. */
  frame(what: string, url: () => Promise<string | undefined>): Promise<Session>;
  stderr(): string;
  stop(): Promise<void>;
}

export async function launch(executable: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<Running> {
  const child = spawn(executable, [...args, '--remote-debugging-port=0'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (data) => (stderr += String(data)));
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const sessions: Session[] = [];
  const stop = async (): Promise<void> => {
    for (const session of sessions) session.close();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await Promise.race([exited, sleep(10_000)]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };
  try {
    const port = await until('порт DevTools', () => /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderr)?.[1]);
    const targets = async (): Promise<Target[]> => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as Target[];
    const open = async (url: string): Promise<Session> => {
      const session = await connect(url);
      sessions.push(session);
      return session;
    };
    const window = await until('окно приложения', async () => (await targets()).find((t) => t.type === 'page' && t.url.endsWith('/renderer/index.html')));
    const page = await open(window.webSocketDebuggerUrl);
    const frame = async (what: string, url: () => Promise<string | undefined>): Promise<Session> => {
      const target = await until(what, async () => {
        const wanted = await url();
        return wanted ? (await targets()).find((t) => t.type === 'iframe' && t.url === wanted) : undefined;
      });
      const session = await open(target.webSocketDebuggerUrl);
      // Окно на раннере может не быть в фокусе, а вид сессий без фокуса отдаёт вывод пачками.
      await session.send('Emulation.setFocusEmulationEnabled', { enabled: true });
      return session;
    };
    return { page, frame, stderr: () => stderr, stop };
  } catch (error) {
    await stop();
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${stderr.slice(-4000)}`);
  }
}
