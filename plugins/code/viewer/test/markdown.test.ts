// Рендер Markdown (FR-16001, FR-16002, NFR-16001) на настоящем санитайзере: `dompurify` над окном `jsdom`. Документ из репозитория недоверенный: набор XSS, ссылки, картинки, якоря.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import createDOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';
import type { MdLink } from '../md-links.ts';
import { markdownRenderer } from '../ui/lib/markdown.ts';
import { PLUGIN_DIR } from './kit.ts';

const dom = new JSDOM('<!doctype html><body></body>');
const win = dom.window;
(globalThis as { CSS?: unknown }).CSS ??= { escape: (s: string) => s };
const render = markdownRenderer(createDOMPurify(win as unknown as Window & typeof globalThis), win.document);
const FILE = '/repo/docs/a.md';

function show(source: string, onLink: (l: Exclude<MdLink, { kind: 'anchor' | 'none' }>) => void = () => undefined): HTMLElement {
  return render(source, { path: FILE, root: '/repo', onLink }).node;
}

const XSS = [
  '<script>window.pwned = 1</script>',
  '<img src=x onerror="window.pwned=1">',
  '<svg onload="window.pwned=1"><circle/></svg>',
  '<a href="javascript:alert(1)">x</a>',
  '[x](javascript:alert(1))',
  '<iframe src="https://evil.example"></iframe>',
  '<object data="x"></object><embed src="x">',
  '<style>body{display:none}</style>',
  '<form action="https://evil.example"><input name=a><button>go</button></form>',
  '<div onclick="alert(1)" style="position:fixed">x</div>',
  '<math><mi xlink:href="javascript:alert(1)">x</mi></math>',
  '<meta http-equiv="refresh" content="0;url=https://evil.example"><base href="https://evil.example/">',
  '<link rel="stylesheet" href="https://evil.example/a.css">',
  '<a href="data:text/html,<script>alert(1)</script>">x</a>',
  '<img src="x" srcset="https://evil.example/a.png 2x">',
  '<video src="x" poster="https://evil.example/p.png"></video><audio src="x"></audio>',
  '<details open ontoggle="alert(1)">x</details>',
  '<a href="https://ok.example" target="_blank" onmouseover="alert(1)">x</a>',
  '<img name="location" id="document" src="data:image/png;base64,AAAA">',
  '<noscript><p title="</noscript><img src=x onerror=alert(1)>"></noscript>',
];

describe('рендер Markdown: вычистка (NFR-16001, XSS-набор)', () => {
  it('скрипты, обработчики событий, javascript: и активные теги вычищены из каждого документа набора', () => {
    for (const source of XSS) {
      const node = show(source);
      const html = node.innerHTML;
      for (const tag of ['script', 'iframe', 'object', 'embed', 'style', 'form', 'button', 'meta', 'base', 'link', 'video', 'audio', 'svg', 'math']) {
        assert.equal(node.querySelectorAll(tag).length, 0, `${tag} в ${source}\n${html}`);
      }
      for (const input of node.querySelectorAll('input')) assert.equal(input.disabled, true, `input в ${source}`);
      assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `обработчик в ${source}\n${html}`);
      assert.doesNotMatch(html, /javascript:/i, `javascript: в ${source}\n${html}`);
      assert.doesNotMatch(html, /(?:^|\s)(?:style|srcset|poster|action|target|name)\s*=/i, `запрещённый атрибут в ${source}\n${html}`);
      assert.doesNotMatch(html, /https:\/\/evil\.example/, `адрес из сети в атрибуте в ${source}\n${html}`);
      assert.equal((win as unknown as { pwned?: number }).pwned, undefined, source);
    }
  });

  it('id и name из документа не затеняют имена окна: у обычных элементов их нет, у заголовков - только якорь md-*', () => {
    const node = show('<img name="location" id="document" src="data:image/png;base64,AAAA">\n\n<a id="x" name="y" href="#z">a</a>\n\n# Раздел');
    for (const e of node.querySelectorAll('*')) {
      if (e.tagName === 'H1') assert.equal(e.id, 'md-раздел');
      else assert.equal(e.id, '', e.tagName);
      assert.equal(e.getAttribute('name'), null);
    }
  });

  it('обычный Markdown (GFM) остаётся: заголовки, списки, таблицы, код, ссылки, отключённые флажки', () => {
    const node = show('# Заголовок\n\n- a\n- [x] сделано\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```js\nconst a = 1;\n```\n\n[сайт](https://example.com)');
    assert.equal(node.querySelectorAll('h1, ul, table, pre code').length, 4);
    const box = node.querySelector('input');
    assert.ok(box?.disabled, 'флажок списка задач отключён');
    assert.equal(node.querySelector('a')?.getAttribute('href'), 'https://example.com');
    assert.equal(node.querySelector('a')?.title, 'https://example.com');
  });
});

describe('рендер Markdown: картинки (FR-16002, NFR-16001)', () => {
  it('data:image показана; картинка из сети не грузится (нет src, рамка, подсказка); локальная без загрузчика - рамка', () => {
    const node = show('![a](data:image/png;base64,AAAA) ![b](https://tracker.example/p.gif) ![c](img/c.png) ![d](//cdn.example/d.png)');
    const [data, net, local, rel] = [...node.querySelectorAll('img')];
    assert.equal(data?.getAttribute('src'), 'data:image/png;base64,AAAA');
    assert.equal(data?.classList.contains('md-blocked'), false);
    assert.equal(net?.getAttribute('src'), null);
    assert.match(net?.title ?? '', /из сети/);
    assert.equal(local?.getAttribute('src'), null);
    assert.ok(local?.classList.contains('md-blocked'));
    assert.match(local?.title ?? '', /Локальная/);
    assert.equal(rel?.getAttribute('src'), null);
    assert.doesNotMatch(node.innerHTML, /tracker\.example|cdn\.example/);
  });

  const withLoader = (source: string, image: (path: string) => Promise<string>): HTMLElement => render(source, { path: FILE, root: '/repo', onLink: () => undefined, image }).node;
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 10));

  it('локальная картинка просит загрузчик путь внутри дерева и получает src; пока грузится - рамка с подписью; из сети загрузчик не зовётся', async () => {
    const asked: string[] = [];
    let give: (url: string) => void = () => undefined;
    const node = withLoader('![c](img/c%20x.png) ![n](https://tracker.example/p.gif) ![d](data:image/png;base64,AAAA) ![r](/shots/r.webp)', (path) => {
      asked.push(path);
      return path.endsWith('c x.png') ? new Promise((r) => (give = r)) : Promise.resolve('data:image/webp;base64,UklGRg==');
    });
    const [c, n, d, r] = [...node.querySelectorAll('img')];
    assert.deepEqual(asked, ['/repo/docs/img/c x.png', '/repo/shots/r.webp']);
    assert.ok(c?.classList.contains('md-pending'));
    assert.equal(c?.getAttribute('src'), null);
    assert.equal(n?.getAttribute('src'), null);
    assert.match(n?.title ?? '', /из сети/);
    assert.equal(d?.getAttribute('src'), 'data:image/png;base64,AAAA');
    await settle();
    assert.equal(r?.getAttribute('src'), 'data:image/webp;base64,UklGRg==');
    give('data:image/png;base64,iVBORw0=');
    await settle();
    assert.equal(c?.getAttribute('src'), 'data:image/png;base64,iVBORw0=');
    assert.equal(c?.classList.contains('md-pending'), false);
    assert.equal(c?.classList.contains('md-blocked'), false);
  });

  it('загрузчик отказал (вне области, слишком велика, не картинка) - рамка с подписью, без src и без ошибки наружу', async () => {
    const node = withLoader('![c](../../../etc/pass.png)', () => Promise.reject(new Error('вне области')));
    await settle();
    const img = node.querySelector('img');
    assert.equal(img?.getAttribute('src'), null);
    assert.ok(img?.classList.contains('md-blocked'));
    assert.equal(img?.classList.contains('md-pending'), false);
    assert.match(img?.title ?? '', /Локальная картинка не загружается/);
  });

  it('документ закрыт до ответа - поздний ответ ничего не ставит', async () => {
    let give: (url: string) => void = () => undefined;
    const doc = render('![c](a.png)', { path: FILE, root: '/repo', onLink: () => undefined, image: () => new Promise((r) => (give = r)) });
    const img = doc.node.querySelector('img');
    doc.dispose();
    give('data:image/png;base64,AAAA');
    await settle();
    assert.equal(img?.getAttribute('src'), null);
  });
});

describe('рендер Markdown: ссылки (FR-16002)', () => {
  const click = (node: HTMLElement, selector: string): Event => {
    const target = node.querySelector(selector);
    assert.ok(target, selector);
    const event = new win.MouseEvent('click', { bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event;
  };

  it('внешняя ссылка и файл уходят виду, окно по ссылке никогда не переходит (preventDefault на каждой)', () => {
    const got: unknown[] = [];
    const node = show('[w](https://example.com/a) [f](../src/main.ts#L12) [r](/README.md) [m](mailto:a@b) [j](javascript:alert(1)) [p](//evil.example)', (l) => got.push(l));
    win.document.body.append(node);
    for (const a of [...node.querySelectorAll('a[href]')]) assert.equal(click(node, `a[href="${a.getAttribute('href')}"]`).defaultPrevented, true, a.outerHTML);
    assert.deepEqual(got, [
      { kind: 'web', url: 'https://example.com/a' },
      { kind: 'file', path: '/repo/src/main.ts', line: 12 },
      { kind: 'file', path: '/repo/README.md' },
    ]);
  });

  it('якорь прокручивает документ к заголовку и виду не уходит; щелчок мимо ссылки ничего не делает', () => {
    const got: unknown[] = [];
    const node = show('[к разделу](#Второй%20раздел)\n\n# Первый\n\n# Второй раздел', (l) => got.push(l));
    win.document.body.append(node);
    const scrolled: string[] = [];
    for (const h of node.querySelectorAll('h1')) h.scrollIntoView = () => void scrolled.push(h.id);
    assert.equal(click(node, 'a').defaultPrevented, true);
    assert.deepEqual(scrolled, ['md-второй-раздел']);
    assert.deepEqual(got, []);
    assert.equal(click(node, 'h1').defaultPrevented, false);
  });
});

describe('вид: разметка не проходит мимо санитайзера', () => {
  it('в исходниках плагина нет innerHTML, outerHTML, insertAdjacentHTML и document.write, кроме проверок в тестах', () => {
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        if (name === 'node_modules' || name === 'dist' || name === 'test') continue;
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (full.endsWith('.ts')) files.push(full);
      }
    };
    walk(PLUGIN_DIR);
    assert.ok(files.length > 10);
    for (const f of files) assert.doesNotMatch(readFileSync(f, 'utf8').replace(/\/\/.*$/gm, ''), /innerHTML|outerHTML|insertAdjacentHTML|document\.write|dangerouslySet/, f);
  });
});
