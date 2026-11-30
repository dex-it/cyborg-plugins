import type { Disposable, UiContext, UiModule } from '@cyborg-harness/contracts';
import { mountEditor } from './lib/editor-view.ts';
import { monacoCode, monacoEditor } from './lib/monaco-adapter.ts';
import { mountViewer } from './lib/viewer-view.ts';

// Один модуль на два вида манифеста (`main` - просмотр, `editor` - окно `cyborg.editor`): Monaco весит мегабайты, и вторая копия в поставке ни к чему.
export function mount(root: HTMLElement, ctx: UiContext): Disposable {
  // Таблица Monaco собрана вместе с модулем (`main.css`), раскладка вида - `view.css`.
  const sheet = document.createElement('link');
  sheet.rel = 'stylesheet';
  sheet.href = new URL('./main.css', import.meta.url).href;
  root.append(sheet);
  return ctx.view === 'editor' ? mountEditor(root, ctx, monacoEditor) : mountViewer(root, ctx, monacoCode);
}

mount satisfies UiModule<HTMLElement>['mount'];
