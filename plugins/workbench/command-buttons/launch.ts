// Свои кнопки запуска сессий на карточках (FR-12013): набор, подсказки и шаблон первого сообщения для `trackers` (`cyborg.launch-buttons`).
// Перенос `ownLaunchButtons` и `launchHint` из src/renderer/launch-buttons.ts ai-cyborg (0406ec7); подстановки заполняет потребитель.

import type { LaunchPlace, LaunchState } from '@cyborg-plugins/contracts';
import { BUILTIN_LAUNCH, LAUNCH_PLACES, launchTitle, parseLaunchButtons } from './prompts.ts';

/** `raw` - корень prompts.json как записан. */
export function launchState(raw: unknown): LaunchState {
  const parsed = parseLaunchButtons(raw);
  // Включённые свои кнопки места, затем негодные: негодную нажать нельзя, но она видна, как негодный встроенный промпт.
  const own = (place: LaunchPlace): LaunchState['buttons'][LaunchPlace] => [
    ...parsed.buttons.filter((b) => b.place === place && !b.disabled).map((b) => ({ label: b.label, title: launchTitle(place, b.label, raw) })),
    ...parsed.bad.flatMap((b) => (b.place === place && b.label !== undefined && !b.disabled && !b.duplicate ? [{ label: b.label, title: launchTitle(place, b.label, raw), bad: true }] : [])),
  ];
  return {
    buttons: { mr: own('mr'), task: own('task'), jira: own('jira') },
    hints: Object.fromEntries(LAUNCH_PLACES.flatMap((place) => BUILTIN_LAUNCH[place].map((b) => [b.id, launchTitle(place, b.id, raw)]))),
  };
}
