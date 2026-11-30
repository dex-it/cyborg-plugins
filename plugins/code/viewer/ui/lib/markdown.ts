import type { DOMPurify as Purifier } from 'dompurify';
import { Marked } from 'marked';
import { imageSource, resolveLink, slugger, type MdLink } from '../../md-links.ts';
import type { MdDoc, MdOptions, MdRenderer } from './ports.ts';

// Рендер Markdown (`src/renderer/markdown.ts` ai-cyborg): `marked` строит разметку, `dompurify` её вычищает, и только вычищенный фрагмент попадает в окно (FR-16001, NFR-16001).
// Документ из репозитория недоверенный: не исполняет кода, не грузит сеть, не задаёт стили окна и не затеняет имена `window` через `id` и `name`. Другого пути разметки в DOM у вида нет:
// `innerHTML` и `insertAdjacentHTML` в плагине не встречаются (тест просматривает исходники вида).

const PURIFY = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: ['style', 'form', 'button', 'textarea', 'select', 'iframe', 'frame', 'object', 'embed', 'video', 'audio', 'source', 'track', 'picture', 'base', 'link', 'meta'],
  FORBID_ATTR: ['style', 'id', 'name', 'srcset', 'background', 'poster', 'ping', 'action', 'formaction', 'target'],
  RETURN_DOM_FRAGMENT: true as const,
};

export const anchorId = (slug: string): string => `md-${slug}`;

const BLOCKED_NETWORK = 'Картинка из сети не загружается';
// Окно плагина читает файлы только текстом (`readText`, `readSlice`), а `file:` вид не открывает (`img-src 'self' data:`): локальная картинка показывается рамкой с подписью.
const BLOCKED_LOCAL = 'Локальная картинка не загружается: файлы читаются только текстом';

export function markdownRenderer(purify: Pick<Purifier, 'sanitize'>, doc: Document): MdRenderer {
  const marked = new Marked({ gfm: true });

  /** Документ Markdown в разметку окна: вычищенный, картинки из сети и файлов не грузятся, заголовкам даны якоря. */
  function fragmentOf(source: string, file: string, root: string): DocumentFragment {
    const html = marked.parse(source, { async: false });
    const fragment = purify.sanitize(html, PURIFY);
    const slug = slugger();
    for (const heading of fragment.querySelectorAll('h1, h2, h3, h4, h5, h6')) heading.id = anchorId(slug(heading.textContent ?? ''));
    for (const img of fragment.querySelectorAll('img')) {
      const src = imageSource(img.getAttribute('src') ?? '', file, root);
      if (src?.startsWith('data:')) {
        img.src = src;
        continue;
      }
      img.removeAttribute('src');
      img.classList.add('md-blocked');
      img.title = src === null ? BLOCKED_NETWORK : BLOCKED_LOCAL;
    }
    for (const input of fragment.querySelectorAll('input')) input.disabled = true;
    for (const a of fragment.querySelectorAll<HTMLAnchorElement>('a[href]')) a.title = a.getAttribute('href') ?? '';
    return fragment;
  }

  return (source: string, options: MdOptions): MdDoc => {
    const node = doc.createElement('div');
    node.className = 'md-view';
    node.tabIndex = 0;
    node.append(fragmentOf(source, options.path, options.root));
    const follow = (event: Event): void => {
      const link = linkOf(event, options.path, options.root);
      if (!link) return;
      // Окно не переходит по ссылке никогда: куда вести, решает вид, а якорь - сам документ.
      event.preventDefault();
      if (link.kind === 'anchor') node.querySelector(`#${CSS.escape(anchorId(slugger()(link.id)))}`)?.scrollIntoView({ block: 'start' });
      else if (link.kind !== 'none') options.onLink(link);
    };
    node.addEventListener('click', follow);
    node.addEventListener('auxclick', follow);
    return { node, dispose: () => node.replaceChildren() };
  };
}

/** Ссылка, по которой щёлкнули в отрендеренном документе, или null, если щелчок не по ссылке. */
export function linkOf(event: Event, file: string, root: string): MdLink | null {
  const a = (event.target as Element | null)?.closest?.('a[href]');
  return a ? resolveLink(a.getAttribute('href') ?? '', file, root) : null;
}
