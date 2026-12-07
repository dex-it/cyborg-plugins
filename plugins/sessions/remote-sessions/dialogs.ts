// Окна плагина (модальные виды) и их данные: «Хосты» с вкладками «Место» и «Вход Claude» (пункт «Хосты…»), «Новая удалённая сессия на хосте»
// (меню запуска на хосте, FR-17001). Главная часть открывает окно с данными, вид всё остальное делает командами плагина; результат окна - то, что вид передал в `modal.close`.

export type HostsTab = 'disk' | 'login';

/** Что окно «Хосты» получает при открытии. */
export interface HostsOpen {
  /** Выбранный проект; пусто - проекта нет. */
  projectId: string;
  /** Хосты проекта, показанные выбором; пусто - вкладка «Место» объясняет, где их задать. */
  hosts: string[];
  /** Вкладка при открытии. */
  tab: HostsTab;
  /** Хост, выбранный сначала (предупреждение о нехватке места); не назван - первый. */
  host?: string;
  /** Предупреждение над таблицей. */
  warning?: string;
}

/** Что вид «Новая удалённая сессия» получает при открытии. */
export interface LaunchOpen {
  projectId: string;
  hosts: string[];
  /** Репозитории проекта: путь и подпись. */
  repos: { path: string; label: string }[];
}

/** Ответ команды `remote-sessions.launch`: вкладка открыта, заметки - чего агенту не хватает на хосте. */
export interface LaunchReply {
  resumeId: string;
  sessionId: string;
  host: string;
  notes: string[];
}

export const basename = (path: string): string => path.replace(/\/+$/, '').split('/').pop() || path;
