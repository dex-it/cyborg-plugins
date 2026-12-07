// Свои кнопки запуска сессий на карточках (FR-12013; ai-cyborg: src/renderer/launch-buttons.ts). Набор, подсказки и шаблон первого сообщения даёт
// `command-buttons` (`cyborg.launch-buttons`); подстановки заполняет `trackers` из проверенной ссылки, как у встроенных. Поставщика нет - только встроенные кнопки.

import type { LaunchPlace, LaunchState } from '@cyborg-plugins/contracts';
import { messageOf, type TrackersEnv } from './env.ts';

export const NO_LAUNCH: LaunchState = { buttons: { mr: [], task: [], jira: [] }, hints: {} };

export const LAUNCH_COMMAND = 'trackers.launch.state';

/** Подсказка в ответе виду: описание и промпт кнопки бывают по 2000 знаков, а ответ несёт до 90 кнопок. */
const TITLE_MAX = 500;
const clip = (text: string): string => (text.length > TITLE_MAX ? `${text.slice(0, TITLE_MAX - 1)}…` : text);

function trimmed(state: LaunchState): LaunchState {
  const place = (list: LaunchState['buttons']['mr']) => list.map((b) => ({ ...b, title: clip(b.title) }));
  return {
    buttons: { mr: place(state.buttons.mr), task: place(state.buttons.task), jira: place(state.buttons.jira) },
    hints: Object.fromEntries(Object.entries(state.hints).map(([id, text]) => [id, clip(text)])),
  };
}

/** Команда `trackers.launch.state` (поставщика нет или он отказал - пустой набор) и сигнал видам о смене набора. */
export function activateLaunch(env: TrackersEnv): void {
  const { ctx } = env;
  const provider = () => ctx.contracts.get('cyborg.launch-buttons', 1);
  const state = async (): Promise<LaunchState> => {
    try {
      const reply = await provider()?.state();
      return reply ? trimmed(reply) : NO_LAUNCH;
    } catch (error) {
      ctx.log(`свои кнопки запуска не прочитаны: ${messageOf(error)}`, 'warn');
      return NO_LAUNCH;
    }
  };
  env.reg(LAUNCH_COMMAND, state);
  const sub = provider()?.onChange(() => {
    for (const view of ['tasks', 'mrs', 'status-card']) void ctx.views.channel(view).post({ type: 'launch' }).catch(() => undefined);
  });
  void sub?.catch((error: unknown) => ctx.log(`подписка на кнопки запуска не взялась: ${messageOf(error)}`, 'warn'));
}

/** Шаблон своей кнопки. Выключенную, негодную и исчезнувшую поставщик отклоняет с причиной: сессия не стартует (ST-12012 AC-7). */
export async function ownTemplate(env: TrackersEnv, place: LaunchPlace, label: string): Promise<string> {
  const provider = env.ctx.contracts.get('cyborg.launch-buttons', 1);
  if (!provider) throw new Error('своя кнопка недоступна: нет плагина кнопок');
  return provider.template(place, label);
}
