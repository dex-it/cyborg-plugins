// Редакторы Monaco в Node не живут: вид просмотра получает подмены своих портов (`viewer/ui/lib/ports.ts`).

import { createRequire } from 'node:module';
import type { markdownRenderer } from '../../plugins/code/viewer/ui/lib/markdown.ts';
import type { CodeFactory, TextEditorFactory } from '../../plugins/code/viewer/ui/lib/ports.ts';

/** Санитайзер той версии, что стоит у `viewer`: не соседней из чужих зависимостей. */
export function sanitizer(window: object): Parameters<typeof markdownRenderer>[0] {
  const required = createRequire(new URL('../../plugins/code/viewer/package.json', import.meta.url))('dompurify') as (root: object) => Parameters<typeof markdownRenderer>[0];
  return required(window);
}

export const codeStub: CodeFactory = () => ({ show: () => undefined, reveal: () => undefined, setDark: () => undefined, dispose: () => undefined });

export interface TextStub {
  /** Ввод человека. */
  type(text: string): void;
}

export function textStub(made: TextStub[]): TextEditorFactory {
  return (_host, options) => {
    let value = options.text;
    const listeners = new Set<() => void>();
    const changed = (text: string): void => {
      value = text;
      for (const l of listeners) l();
    };
    made.push({ type: changed });
    return {
      getValue: () => value,
      setValue: changed,
      setProblems: () => undefined,
      onChange: (listener) => (listeners.add(listener), { dispose: () => void listeners.delete(listener) }),
      onSave: () => undefined,
      focus: () => undefined,
      setDark: () => undefined,
      dispose: () => undefined,
    };
  };
}
