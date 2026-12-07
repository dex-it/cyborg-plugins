import type { Disposable, OsFs, Subscription } from '@cyborg-harness/contracts';
import { inputGate, type HookEvent, type InputGate } from './hooks.ts';

// `Agent.acceptsInput` и `onInput` (cyborg.agent 1.2): состояние ввода по файлу событий сессии. Файл читается с начала один раз, дальше только хвост,
// поэтому подхваченная после перезапуска сессия знает свои открытые вызовы. Чтения одной сессии идут по очереди.

const SLICE_BYTES = 256 * 1024;

interface State {
  readonly gate: InputGate;
  readonly listeners: Set<(accepts: boolean) => void>;
  offset: number;
  accepts: boolean;
  reading: Promise<void>;
}

export interface InputStates {
  /** Ответ по всему, что хуки записали к моменту вызова. Нет файла сессии - `false`. */
  accepts(sessionId: string): Promise<boolean>;
  /** Значение сразу после подписки и каждая его смена. */
  watch(sessionId: string, listener: (accepts: boolean) => void): Subscription;
  /** Сессия запускается заново или завершилась: подписчики получают `false`. */
  drop(sessionId: string): void;
}

export function inputStates(fs: OsFs, dir: string, eventsFile: (sessionId: string) => string): InputStates {
  const states = new Map<string, State>();
  const stateOf = (sessionId: string): State => {
    let state = states.get(sessionId);
    if (!state) {
      state = { gate: inputGate(), listeners: new Set(), offset: 0, accepts: false, reading: Promise.resolve() };
      states.set(sessionId, state);
    }
    return state;
  };

  const read = async (file: string, state: State): Promise<void> => {
    for (;;) {
      const slice = await fs.readSlice(file, state.offset, SLICE_BYTES);
      const end = slice.text.lastIndexOf('\n') + 1;
      // Строка длиннее куска (большой вывод инструмента) пропускается: её вызов снимет конец хода.
      if (end === 0 && slice.bytes < SLICE_BYTES) break;
      const whole = end === 0 ? slice.text : slice.text.slice(0, end);
      state.offset += end === 0 ? slice.bytes : new TextEncoder().encode(whole).length;
      for (const line of whole.split('\n')) {
        try {
          state.gate.note(JSON.parse(line) as HookEvent);
        } catch {
          // Пустая или обрезанная строка.
        }
      }
    }
    if (state.gate.accepts() === state.accepts) return;
    state.accepts = state.gate.accepts();
    for (const listener of state.listeners) listener(state.accepts);
  };

  /** `false` - файл не прочитан: что записали хуки, неизвестно. */
  const refresh = (sessionId: string, state: State): Promise<boolean> => {
    const file = eventsFile(sessionId);
    const done = state.reading.then(() => read(file, state)).then(() => true, () => false);
    state.reading = done.then(() => undefined);
    return done;
  };

  return {
    async accepts(sessionId) {
      const exists = await fs.stat(eventsFile(sessionId)).then(() => true, () => false);
      if (!exists) return false;
      const state = stateOf(sessionId);
      return (await refresh(sessionId, state)) && state.accepts;
    },
    watch(sessionId, listener) {
      const name = eventsFile(sessionId).slice(dir.length + 1);
      const state = stateOf(sessionId);
      let closed = false;
      const watching: Promise<Disposable | undefined> = refresh(sessionId, state)
        .then(async () => {
          if (closed) return undefined;
          state.listeners.add(listener);
          listener(state.accepts);
          const watcher = await fs.watch(dir, (names) => {
            if (names.length === 0 || names.includes(name)) void refresh(sessionId, state);
          });
          // Наблюдатель взводится позже возврата вызова (macOS): записанное в этом зазоре дочитывается сразу.
          void refresh(sessionId, state);
          return watcher;
        })
        .catch(() => undefined);
      return {
        dispose: () => {
          closed = true;
          state.listeners.delete(listener);
          void watching.then((w) => w?.dispose());
        },
      };
    },
    drop(sessionId) {
      const state = states.get(sessionId);
      if (!state) return;
      states.delete(sessionId);
      if (state.accepts) for (const listener of state.listeners) listener(false);
    },
  };
}
