import type { Disposable, UiContext, UiModule } from '@cyborg-harness/contracts';
import { mountEditor } from './lib/editor-view.ts';
import { loadMonaco } from './lib/monaco-load.ts';

// Вид `editor` (окно `cyborg.editor`): тот же Monaco, что у просмотра (`ui/monaco.js`), вторая копия в поставке ни к чему.
export function mount(root: HTMLElement, ctx: UiContext): Disposable {
  let inner: Disposable | undefined;
  let gone = false;
  loadMonaco(root).then(
    (monaco) => {
      if (!gone) inner = mountEditor(root, ctx, monaco.monacoEditor);
    },
    (error: unknown) => {
      root.textContent = `Редактор не загружен: ${error instanceof Error ? error.message : String(error)}`;
    },
  );
  return {
    dispose() {
      gone = true;
      inner?.dispose();
    },
  };
}

mount satisfies UiModule<HTMLElement>['mount'];
