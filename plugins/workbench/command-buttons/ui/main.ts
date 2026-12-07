import type { Disposable, UiContext } from '@cyborg-harness/contracts';
import { mountButtons } from './window.ts';

export const mount = (root: HTMLElement, ctx: UiContext): Disposable => mountButtons(root, ctx);
