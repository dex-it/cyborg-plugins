// Правый клик по терминалу удалённой сессии (src/renderer/remote-paste.ts ai-cyborg). Claude на хосте включает мышиный режим и при правом клике зовёт xclip,
// которого там нет: буфер вставляет вид. После выделения тот же клик копирует (OSC 52) и вставлять не должен.

/** Удалённая вкладка - вкладка агента плагина `remote-sessions`. */
export const remoteTab = (agent: string): boolean => agent === 'remote-sessions';

export class RemotePaste {
  private selected = false;

  /** Программа скопировала выделение (OSC 52). */
  copied(): void {
    this.selected = true;
  }

  /** Левый клик снял выделение. */
  reset(): void {
    this.selected = false;
  }

  rightClick(mouseTracking: boolean): boolean {
    const selected = this.selected;
    this.selected = false;
    return mouseTracking && !selected;
  }
}

/** Слушатели на узле терминала до отмены `signal`: узел переживает терминал, при переподключении он получает новый. */
export function bindRemotePaste(host: EventTarget, paste: RemotePaste, mouseTracking: () => boolean, pasteFromClipboard: () => void, signal: AbortSignal): void {
  host.addEventListener('mousedown', (event) => void ((event as MouseEvent).button === 0 && paste.reset()), { capture: true, signal });
  host.addEventListener('contextmenu', () => void (paste.rightClick(mouseTracking()) && pasteFromClipboard()), { signal });
}
