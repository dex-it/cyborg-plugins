// Markdown ответа в окне «Вопрос по сессии». Текст модели недоверенный: санитизируется, сеть не грузит (картинки вырезаются), ссылки открывает главная часть.
// Правила чистки - как у просмотрщика ai-cyborg (src/renderer/markdown.ts). Отдельный модуль: DOMPurify нужен настоящий DOM, тесты вида его не грузят.

import DOMPurify from 'dompurify';
import { Marked } from 'marked';

const marked = new Marked({ gfm: true });
const PURIFY = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: ['style', 'form', 'button', 'textarea', 'select', 'iframe', 'frame', 'object', 'embed', 'video', 'audio', 'source', 'track', 'picture', 'base', 'link', 'meta', 'img'],
  FORBID_ATTR: ['style', 'id', 'name', 'srcset', 'background', 'poster', 'ping', 'action', 'formaction'],
  RETURN_DOM_FRAGMENT: true as const,
};

export function renderAnswer(target: HTMLElement, text: string, link: (href: string) => void): void {
  const fragment = DOMPurify.sanitize(marked.parse(text, { async: false }) as string, PURIFY) as unknown as DocumentFragment;
  for (const input of fragment.querySelectorAll('input')) input.disabled = true;
  for (const a of fragment.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    const href = a.getAttribute('href') ?? '';
    a.title = href;
    a.addEventListener('click', (event) => {
      // Переход внутри фрейма вида увёл бы сам вид: открывает только главная часть.
      event.preventDefault();
      if (href && !href.startsWith('#')) link(href);
    });
  }
  target.replaceChildren(fragment);
}
