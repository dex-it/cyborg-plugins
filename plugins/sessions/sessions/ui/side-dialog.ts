// Окно вопроса по выделенному в терминале: ответы форка сессии и уточняющие вопросы по тому же фрагменту. Перенос src/renderer/side-dialog.ts ai-cyborg:
// вопрос уходит командой `sessions.side-ask`, место окна лежит в памяти вида, Markdown рисует переданный `render` (в тестах без DOM - текст как есть).

import { el } from './dom.ts';
import { fitBox, type Box } from './side-geometry.ts';
import { DEFAULT_SIDE_QUESTION, sideFailure, sidePrompt, sideUsageLine, type SideAnswer, type SideTurn } from '../side-question.ts';

export interface SideHost {
  ask(prompt: string): Promise<SideAnswer>;
  render: ((target: HTMLElement, text: string, link: (href: string) => void) => void) | undefined;
  link(href: string): void;
  savedBox(): Box | null;
  saveBox(box: Box): void;
  focusTerminal(): void;
}

export class SideDialog {
  readonly el = el('div', { className: 'side-dialog' });
  private readonly fragmentEl = el('pre', { className: 'side-fragment' });
  private readonly thread = el('div', { className: 'side-thread' });
  private readonly input = el('textarea', { className: 'side-input', rows: 2, placeholder: 'Уточнить… Enter - спросить, Shift+Enter - новая строка' });
  private readonly host: SideHost;
  private observer: ResizeObserver | undefined;
  private fragment = '';
  private history: SideTurn[] = [];
  private busy = false;
  // Новый фрагмент начинает разговор заново: ответ на прежний вопрос в него уже не попадает.
  private generation = 0;
  private placing = false;

  constructor(parent: HTMLElement, host: SideHost) {
    this.host = host;
    this.el.setAttribute('role', 'dialog');
    this.el.setAttribute('aria-label', 'Вопрос по сессии');
    this.el.hidden = true;
    const header = el('div', { className: 'side-header' });
    const close = el('button', { className: 'side-close', textContent: '×', title: 'Закрыть (Esc)', type: 'button' });
    close.addEventListener('click', () => this.close());
    header.append(el('span', { className: 'side-title', textContent: 'Вопрос по сессии' }), close);
    header.addEventListener('pointerdown', (event) => this.drag(event as PointerEvent, header));
    // Размер меняет угол окна (CSS resize); событие о конце изменения браузер не шлёт.
    if (typeof ResizeObserver !== 'undefined') {
      this.observer = new ResizeObserver(() => {
        if (!this.el.hidden && !this.placing) this.save();
      });
      this.observer.observe(this.el);
    }
    this.input.addEventListener('keydown', (event) => {
      const e = event as KeyboardEvent;
      if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
      e.preventDefault();
      const question = this.input.value.trim();
      if (!question || this.busy) return;
      this.input.value = '';
      void this.ask(question);
    });
    this.el.addEventListener('keydown', (event) => {
      const e = event as KeyboardEvent;
      if (e.key !== 'Escape') return;
      e.preventDefault();
      this.close();
    });
    this.el.append(header, this.fragmentEl, this.thread, this.input);
    parent.append(this.el);
  }

  /** Новый фрагмент: разговор с начала, первый вопрос - пояснить фрагмент. */
  start(fragment: string): void {
    this.generation++;
    this.fragment = fragment;
    this.history = [];
    this.busy = false;
    this.fragmentEl.textContent = fragment.trim();
    this.thread.replaceChildren();
    this.el.hidden = false;
    this.place();
    this.input.focus();
    void this.ask(DEFAULT_SIDE_QUESTION);
  }

  close(): void {
    this.generation++;
    this.busy = false;
    this.el.hidden = true;
    this.host.focusTerminal();
  }

  /** Вкладка закрыта или вид выключен. */
  dispose(): void {
    this.generation++;
    this.observer?.disconnect();
    this.el.remove();
  }

  /** Сохранённое место и размер, вписанные в панель этого терминала. */
  private place(): void {
    const area = this.el.parentElement;
    if (!area?.getBoundingClientRect) return;
    this.placing = true;
    const r = this.el.getBoundingClientRect();
    const a = area.getBoundingClientRect();
    this.apply(fitBox(this.host.savedBox() ?? { left: r.left - a.left, top: r.top - a.top, width: r.width, height: r.height }, a.width, a.height));
    requestAnimationFrame(() => (this.placing = false));
  }

  private apply(box: Box): void {
    Object.assign(this.el.style, { left: `${String(box.left)}px`, top: `${String(box.top)}px`, right: 'auto', width: `${String(box.width)}px`, height: `${String(box.height)}px` });
  }

  private box(): Box {
    const a = this.el.parentElement?.getBoundingClientRect();
    const r = this.el.getBoundingClientRect();
    return { left: r.left - (a?.left ?? 0), top: r.top - (a?.top ?? 0), width: r.width, height: r.height };
  }

  private save(): void {
    this.host.saveBox(this.box());
  }

  private drag(event: PointerEvent, header: HTMLElement): void {
    if (event.button !== 0 || (event.target as HTMLElement).closest('button')) return;
    const area = this.el.parentElement?.getBoundingClientRect();
    if (!area) return;
    event.preventDefault();
    const start = this.box();
    const from = { x: event.clientX, y: event.clientY };
    header.setPointerCapture(event.pointerId);
    const move = (e: PointerEvent): void => this.apply(fitBox({ ...start, left: start.left + e.clientX - from.x, top: start.top + e.clientY - from.y }, area.width, area.height));
    const up = (): void => {
      header.removeEventListener('pointermove', move);
      header.removeEventListener('pointerup', up);
      header.removeEventListener('pointercancel', up);
      this.save();
    };
    header.addEventListener('pointermove', move);
    header.addEventListener('pointerup', up);
    header.addEventListener('pointercancel', up);
  }

  private async ask(question: string): Promise<void> {
    const generation = this.generation;
    this.busy = true;
    const turn = el('div', { className: 'side-turn' });
    const answerEl = el('div', { className: 'side-answer pending', textContent: 'Думаю…' });
    turn.append(el('div', { className: 'side-question', textContent: question }), answerEl);
    this.thread.append(turn);
    turn.scrollIntoView?.({ block: 'nearest' });
    const started = performance.now();
    const tick = setInterval(() => (answerEl.textContent = `Думаю… ${String(Math.round((performance.now() - started) / 1000))} с`), 1000);
    let answer: SideAnswer;
    try {
      answer = await this.host.ask(sidePrompt(this.fragment, this.history, question));
    } catch (error) {
      answer = { ok: false, reason: error instanceof Error ? error.message : String(error) };
    } finally {
      clearInterval(tick);
    }
    if (generation !== this.generation) return;
    this.busy = false;
    answerEl.classList.remove('pending');
    if (answer.ok && answer.text) {
      if (this.host.render) this.host.render(answerEl, answer.text, (href) => this.host.link(href));
      else answerEl.textContent = answer.text;
      this.history.push({ question, answer: answer.text });
    } else {
      answerEl.classList.add('failed');
      answerEl.textContent = sideFailure(answer);
    }
    const usage = sideUsageLine(answer);
    if (usage) turn.append(el('div', { className: 'side-usage', textContent: usage }));
    turn.scrollIntoView?.({ block: 'nearest' });
    if (this.el.contains(document.activeElement) || document.activeElement === document.body) this.input.focus();
  }
}
