// Свои кнопки запуска в видах (FR-12013): вид читает действующий набор командой и рисует кнопки после встроенных. Набора нет - только встроенные.

import type { LaunchPlace, LaunchState } from '@cyborg-plugins/contracts';

export const NO_LAUNCH: LaunchState = { buttons: { mr: [], task: [], jira: [] }, hints: {} };

export async function readLaunch(run: (command: string) => Promise<unknown>): Promise<LaunchState> {
  try {
    const reply = (await run('trackers.launch.state')) as LaunchState | undefined;
    return reply?.buttons ? reply : NO_LAUNCH;
  } catch {
    return NO_LAUNCH;
  }
}

/** Кнопки своего места: негодная видна недоступной, причина - в подсказке; `blocked` - сессии негде открыться. */
export function ownButtons(launch: LaunchState, place: LaunchPlace, press: (label: string, button: HTMLElement) => void, blocked = ''): HTMLElement[] {
  return launch.buttons[place].map((own) => {
    const button = document.createElement('button');
    button.textContent = own.label;
    button.dataset.action = 'own';
    button.title = blocked || own.title;
    button.disabled = blocked !== '' || own.bad === true;
    button.addEventListener('click', (event) => {
      // Клик не доходит до строки и документа: меню выбора репозитория не закрывается сразу.
      event.stopPropagation();
      press(own.label, button);
    });
    return button;
  });
}
