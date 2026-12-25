// Что главная часть отдаёт виду: только данные (проходят structuredClone), типы общие для главной части и вида.

/** Ответ `viewer.read` (канал `fs:read` ai-cyborg): текст файла либо причина, по которой его не показать. */
export interface ReadReply {
  readonly content?: string;
  readonly error?: string;
}

/** Ответ `viewer.write` (канал `fs:write` ai-cyborg): записано, диск разошёлся с версией, от которой шла правка (без `force` запись не сделана), либо причина отказа записи. */
export type WriteReply = { readonly saved: true } | { readonly conflict: true } | { readonly error: string };

/** Вкладка просмотра: документ окна и файл в нём. `line` - строка, к которой надо перейти (один раз: главная часть отдаёт её первому прочитавшему). */
export interface TabInfo {
  readonly doc: string;
  readonly path: string;
  readonly title: string;
  readonly line?: number;
  /** Файл клона на хосте удалённой сессии (открыт `viewer.open-remote`): только просмотр текста, без правки Markdown и «Открыть в системе» (FR-17006). */
  readonly remote?: true;
}

/** Ответ `viewer.image`: число кусков, которые уйдут сообщениями `image`, либо причина, по которой картинки нет. */
export type ImageReply = { readonly chunks: number } | { readonly error: string };

/**
 * Сообщение главной части виду `main`: что-то изменилось, вид просит `viewer.tabs`; `reveal` - показать вкладку документа; `resync` - плагин поднят заново и ядро числа
 * несохранённого не знает, вид сообщает его снова; `image` - кусок адреса картинки (`index` из `count`, куски одной картинки склеиваются по `id`).
 */
export type ViewMessage =
  | { readonly type: 'tabs' }
  | { readonly type: 'reveal'; readonly doc: string }
  | { readonly type: 'resync' }
  | { readonly type: 'image'; readonly id: string; readonly index: number; readonly count: number; readonly part: string };

/** Замечание проверки текста редактора: строка и столбец с единицы. */
export interface Problem {
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

/** Что главная часть передаёт окну редактора (`ctx.modal.data`). */
export interface EditorData {
  readonly title: string;
  readonly text: string;
  readonly language: 'json' | 'markdown' | 'text';
  /** Схема проверки (подмножество JSON Schema); без неё сохранение не проверяется. */
  readonly schema: Readonly<Record<string, unknown>> | null;
}
