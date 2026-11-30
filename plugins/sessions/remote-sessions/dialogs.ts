// Окна плагина (модальные виды) и их данные: «Место на хостах» (menu:host-disk), «Вход Claude на хостах» (menu:claude-token), «Новая удалённая сессия на хосте»
// (меню запуска на хосте, FR-17001). Главная часть открывает окно с данными, вид всё остальное делает командами плагина; результат окна - то, что вид передал в `modal.close`.

/** Что вид «Место на хостах» получает при открытии. */
export interface DiskOpen {
  projectId: string;
  /** Хосты проекта, показанные выбором. */
  hosts: string[];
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
