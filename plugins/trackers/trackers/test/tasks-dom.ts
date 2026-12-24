// Подставной DOM для тестов видов trackers: ровно то, что трогают вид «Задачи» и его монтирование (дерево, классы, атрибуты, события с всплытием). Настоящий фрейм, CSP и элементы cy-* проверяет окно приложения.

export type Ev = { target: FakeNode; key?: string | undefined; stopped: boolean; stopPropagation(): void; preventDefault(): void };

export class FakeNode {
  className = '';
  textContent = '';
  title = '';
  hidden = false;
  disabled = false;
  checked = false;
  value = '';
  type = '';
  tabIndex = -1;
  scrollTop = 0;
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  attrs: Record<string, string> = {};
  children: FakeNode[] = [];
  parentElement: FakeNode | null = null;
  private listeners: { type: string; fn: (e: Ev) => void }[] = [];
  readonly tag: string;
  constructor(tag = '') {
    this.tag = tag;
  }
  classList = {
    add: (c: string) => { this.className = `${this.className} ${c}`.trim(); },
    remove: (c: string) => { this.className = this.className.split(' ').filter((x) => x !== c).join(' '); },
    toggle: (c: string, on?: boolean) => {
      const has = this.className.split(' ').includes(c);
      if (on ?? !has) { if (!has) this.classList.add(c); } else this.classList.remove(c);
    },
  };
  setAttribute(k: string, v: string): void { this.attrs[k] = v; }
  append(...nodes: FakeNode[]): void { for (const n of nodes) { n.parentElement = this; this.children.push(n); } }
  replaceChildren(...nodes: FakeNode[]): void { this.children = []; this.append(...nodes); }
  addEventListener(type: string, fn: (e: Ev) => void): void { this.listeners.push({ type, fn }); }
  fire(type: string, init: { key?: string } = {}): Ev {
    const ev: Ev = { target: this, key: init.key, stopped: false, stopPropagation() { this.stopped = true; }, preventDefault() {} };
    for (let n: FakeNode | null = this; n && !ev.stopped; n = n.parentElement) {
      if (n.disabled && type === 'click') break;
      for (const l of n.listeners) if (l.type === type) l.fn(ev);
    }
    return ev;
  }
  rect = { left: 10, bottom: 20 };
  getBoundingClientRect(): { left: number; bottom: number } { return this.rect; }
  click(): void { this.fire('click'); }
  all(): FakeNode[] { return [this, ...this.children.flatMap((c) => c.all())]; }
  text(): string { return this.all().map((n) => n.textContent).join('|'); }
}

(globalThis as any).document = {
  createElement: (tag: string) => new FakeNode(tag),
  createTextNode: (text: string) => Object.assign(new FakeNode('#text'), { textContent: text }),
};
