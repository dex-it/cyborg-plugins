import type { Disposable, UiContext } from '@cyborg-harness/contracts';
import { mountJobs } from './jobs.ts';
import { mountButtons } from './window.ts';

// Один модуль на два вида манифеста: окно «Кнопки» (`buttons`) и панель фоновых команд (`jobs`).
export const mount = (root: HTMLElement, ctx: UiContext): Disposable => (ctx.view === 'jobs' ? mountJobs(root, ctx) : mountButtons(root, ctx));
