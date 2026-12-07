// Панель фоновых команд: «Идёт» с «Остановить», итог с хвостом вывода и «Закрыть» (FR-22013, D-52). Перенос src/renderer/action-jobs.ts ai-cyborg (0406ec7);
// у ai-cyborg это уведомления поверх окна, здесь - выезжающая панель (`area: "popup"`), которую главная часть показывает при запуске. Фокуса панель не берёт.

import type { Disposable, UiContext } from '@cyborg-harness/contracts';
import type { JobView } from '../action-jobs.ts';
import { el } from './dom.ts';

export interface JobsApi {
  list(): Promise<JobView[]>;
  stop(id: number): Promise<unknown>;
  close(id: number): Promise<unknown>;
  onChange(listener: () => void): { dispose(): unknown };
}

function notice(job: JobView, api: JobsApi): HTMLElement {
  const box = el('div', `action-job ${job.state}`);
  box.dataset.job = String(job.id);
  box.setAttribute('role', 'status');
  const head = el('div', 'action-job-head');
  head.append(el('span', 'action-job-title', job.title));
  const running = job.state === 'running';
  const button = el('button', 'action-job-button', running ? 'Остановить' : 'Закрыть') as HTMLButtonElement;
  button.type = 'button';
  button.addEventListener('click', () => {
    button.disabled = true;
    void (running ? api.stop(job.id) : api.close(job.id)).catch(() => {
      button.disabled = false;
    });
  });
  head.append(button);
  box.append(head);
  if (!running) {
    const out = el('pre', 'action-job-lines');
    out.textContent = job.lines.join('\n');
    box.append(out);
  }
  return box;
}

export interface JobsPanel extends Disposable {
  /** «Уже идёт»: прокрутить к уведомлению и подсветить его, фокуса не брать (цель п.7.23). */
  reveal(id: number): void;
}

const FLASH_MS = 1200;

/** Реестр живёт в главной части: вид после перезагрузки берёт его заново (ST-22005 AC-7). */
export function initJobs(host: HTMLElement, api: JobsApi): JobsPanel {
  // Ответы приходят не обязательно по порядку: показывается только ответ на последний запрос.
  let asked = 0;
  let disposed = false;
  const shown = new Map<number, HTMLElement>();
  // Просьба пришла раньше списка: подсветится, когда уведомление появится.
  let wanted: number | undefined;
  const flash = (): void => {
    const box = wanted === undefined ? undefined : shown.get(wanted);
    if (!box) return;
    wanted = undefined;
    box.scrollIntoView({ block: 'nearest' });
    box.classList.add('flash');
    setTimeout(() => box.classList.remove('flash'), FLASH_MS);
  };
  const refresh = (): void => {
    const ticket = ++asked;
    void api.list().then(
      (list) => {
        if (disposed || ticket !== asked) return;
        shown.clear();
        for (const job of list) shown.set(job.id, notice(job, api));
        host.replaceChildren(...(list.length ? [...shown.values()] : [el('p', 'action-jobs-empty', 'Фоновых команд нет')]));
        flash();
      },
      () => undefined,
    );
  };
  const listening = api.onChange(refresh);
  refresh();
  return {
    reveal(id) {
      wanted = id;
      flash();
    },
    dispose() {
      disposed = true;
      void listening.dispose();
    },
  };
}

export function mountJobs(root: HTMLElement, ctx: UiContext): Disposable {
  const sheet = document.createElement('link');
  sheet.rel = 'stylesheet';
  sheet.href = new URL('./jobs.css', import.meta.url).href;
  const host = el('div', 'action-jobs');
  root.append(sheet, host);
  const panel = initJobs(host, {
    list: () => ctx.commands.run('command-buttons.jobs') as Promise<JobView[]>,
    stop: (id) => ctx.commands.run('command-buttons.job-stop', id),
    close: (id) => ctx.commands.run('command-buttons.job-close', id),
    onChange: (listener) => ctx.channel.onMessage((message) => (message as { type?: string }).type === 'changed' && listener()),
  });
  const reveals = ctx.channel.onMessage((message) => {
    const { type, id } = message as { type?: string; id?: number };
    if (type === 'reveal' && typeof id === 'number') panel.reveal(id);
  });
  return {
    dispose() {
      void reveals.dispose();
      void panel.dispose();
      root.replaceChildren();
    },
  };
}
