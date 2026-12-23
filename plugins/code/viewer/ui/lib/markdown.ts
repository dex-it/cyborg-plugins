import type { DOMPurify as Purifier } from 'dompurify';
import { Marked } from 'marked';
import { imageTarget, resolveLink, slugger, type MdLink } from '../../md-links.ts';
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
// Вид `file:` не открывает (`img-src 'self' data:`): локальную картинку читает главная часть (`fs.readDataUrl`) и отдаёт адресом `data:`; не прочиталась (вне области, велика, не картинка) -
// рамка с подписью.
const BLOCKED_LOCAL = 'Локальная картинка не загружается: вне области, слишком велика или не картинка';
const PENDING_LOCAL = 'Картинка загружается';

export function markdownRenderer(purify: Pick<Purifier, 'sanitize'>, doc: Document): MdRenderer {
  const marked = new Marked({ gfm: true });

  /** Документ Markdown в разметку окна: вычищенный, картинки из сети и файлов не грузятся, заголовкам даны якоря. */
  function fragmentOf(source: string, file: string, root: string, load: ((path: string) => Promise<string>) | undefined, alive: () => boolean): DocumentFragment {
    const html = marked.parse(source, { async: false });
    // С dompurify 3.5.1 тип допускает `null`: тогда документ пуст, невычищенная разметка в окно не попадает.
    const fragment = purify.sanitize(html, PURIFY) ?? doc.createDocumentFragment();
    const slug = slugger();
    for (const heading of fragment.querySelectorAll('h1, h2, h3, h4, h5, h6')) heading.id = anchorId(slug(heading.textContent ?? ''));
    for (const img of fragment.querySelectorAll('img')) {
      const target = imageTarget(img.getAttribute('src') ?? '', file, root);
      if (target !== null && 'data' in target) {
        img.src = target.data;
        continue;
      }
      img.removeAttribute('src');
      if (target === null) {
        img.classList.add('md-blocked');
        img.title = BLOCKED_NETWORK;
      } else if (load === undefined) {
        img.classList.add('md-blocked');
        img.title = BLOCKED_LOCAL;
      } else {
        img.classList.add('md-pending');
        img.title = PENDING_LOCAL;
        load(target.path).then(
          (url) => {
            if (!alive()) return;
            img.classList.remove('md-pending');
            img.removeAttribute('title');
            img.src = url;
          },
          () => {
            if (!alive()) return;
            img.classList.replace('md-pending', 'md-blocked');
            img.title = BLOCKED_LOCAL;
          },
        );
      }
    }
    for (const input of fragment.querySelectorAll('input')) input.disabled = true;
    for (const a of fragment.querySelectorAll<HTMLAnchorElement>('a[href]')) a.title = a.getAttribute('href') ?? '';
    return fragment;
  }

  return (source: string, options: MdOptions): MdDoc => {
    const node = doc.createElement('div');
    node.className = 'md-view';
    node.tabIndex = 0;
    let alive = true;
    node.append(fragmentOf(source, options.path, options.root, options.image, () => alive));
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
    return {
      node,
      dispose: () => {
        alive = false;
        node.replaceChildren();
      },
    };
  };
}

/** Ссылка, по которой щёлкнули в отрендеренном документе, или null, если щелчок не по ссылке. */
export function linkOf(event: Event, file: string, root: string): MdLink | null {
  const a = (event.target as Element | null)?.closest?.('a[href]');
  return a ? resolveLink(a.getAttribute('href') ?? '', file, root) : null;
}
