import type { Disposable, UiContext, UiModule } from '@cyborg-harness/contracts';
import DOMPurify from 'dompurify';
import { loadMonaco, type Monaco } from './lib/monaco-load.ts';
import { markdownRenderer } from './lib/markdown.ts';
import { mountViewer } from './lib/viewer-view.ts';

// Вид «Просмотр». Monaco сюда не вшит: вид просит его перед первым редактором (`ready`), фабрики портов зовутся только после этого.
export function mount(root: HTMLElement, ctx: UiContext): Disposable {
  let monaco: Monaco | undefined;
  const editors = (): Monaco => {
    if (monaco === undefined) throw new Error('редактор ещё не загружен');
    return monaco;
  };
  return mountViewer(
    root,
    ctx,
    (host, options) => editors().monacoCode(host, options),
    { render: markdownRenderer(DOMPurify, document), edit: (host, options) => editors().monacoEditor(host, options) },
    async () => {
      monaco = await loadMonaco(root);
    },
  );
}

mount satisfies UiModule<HTMLElement>['mount'];
