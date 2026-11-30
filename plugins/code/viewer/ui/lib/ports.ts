import type { MdLink } from '../../md-links.ts';
import type { Problem } from '../../protocol.ts';

// Что виду нужно от редактора. Логика вида (вкладки, чтение, сравнение, переход к строке, ошибки) не знает Monaco и проверяется тестами через эти порты;
// настоящий Monaco - `monaco-adapter.ts`.

/** Показ одного файла: обычный редактор либо сравнение с HEAD в одной колонке, только чтение. */
export interface CodeView {
  /** Показать содержимое; `head` не `null` и не равен тексту - сравнение с HEAD, иначе обычный просмотр. Повторный вызов обновляет показанное. */
  show(content: string, head: string | null): void;
  /** Строка с единицы в центр окна, кратко подсвечена (в сравнении ищется в рабочей версии). */
  reveal(line: number): void;
  /** Тема окна сменилась. */
  setDark(dark: boolean): void;
  dispose(): void;
}

export interface CodeOptions {
  /** Путь файла: по имени и расширению выбирается язык подсветки. */
  readonly path: string;
  readonly dark: boolean;
  readonly fontFamily: string | undefined;
  /** Человек открыл ссылку в тексте (http и https). */
  readonly onLink: (url: string) => void;
}

export type CodeFactory = (host: HTMLElement, options: CodeOptions) => CodeView;

/** Редактор текста для окна `cyborg.editor`. */
export interface TextEditor {
  getValue(): string;
  /** Заменяет весь текст (перечитано с диска); слушатели изменения при этом тоже зовутся, как при правке человеком. */
  setValue(text: string): void;
  /** Строка с единицы в центр окна и кратко подсвечена; есть у редактора Markdown. */
  reveal?(line: number): void;
  /** Замечания проверки маркерами по строкам и столбцам. */
  setProblems(problems: readonly Problem[]): void;
  /** Текст изменён человеком. */
  onChange(listener: () => void): { dispose(): void };
  /** Cmd/Ctrl+S. */
  onSave(listener: () => void): void;
  focus(): void;
  setDark(dark: boolean): void;
  dispose(): void;
}

export interface TextEditorOptions {
  readonly text: string;
  readonly language: 'json' | 'markdown' | 'text';
  readonly dark: boolean;
  readonly fontFamily: string | undefined;
}

export type TextEditorFactory = (host: HTMLElement, options: TextEditorOptions) => TextEditor;

/** Тёмная ли тема окна по токенам ядра. */
export const isDark = (tokens: Readonly<Record<string, string>>): boolean => tokens['--cy-scheme'] === 'dark';

/** Файл показывается сравнением с HEAD, только если в HEAD он есть и отличается от рабочей версии (`FileViewer.read` ai-cyborg). */
export const differsFromHead = (content: string, head: string | null): head is string => head !== null && head !== content;

export const RUN_LABEL = '▶ Запустить в терминале';

/** Что нужно отрисовать документу Markdown: путь файла, корень его дерева для относительных ссылок и что делать со ссылкой (якорь прокручивает сам документ). */
export interface MdOptions {
  readonly path: string;
  readonly root: string;
  readonly onLink: (link: Exclude<MdLink, { kind: 'anchor' | 'none' }>) => void;
  /** Адрес `data:` локальной картинки по абсолютному пути (читает главная часть); без него и при отказе - рамка с подписью. */
  readonly image?: (path: string) => Promise<string>;
}

/** Отрисованный документ Markdown: готовый узел для вставки в окно. */
export interface MdDoc {
  readonly node: HTMLElement;
  dispose(): void;
}

/** Рисует Markdown вычищенной разметкой (`markdown.ts`); в тестах вида - подставной, санитайзер проверяется отдельно на настоящем DOM. */
export type MdRenderer = (source: string, options: MdOptions) => MdDoc;

/** Всё, что нужно виду для файлов Markdown: документ и редактор исходника. */
export interface MarkdownKit {
  readonly render: MdRenderer;
  readonly edit: TextEditorFactory;
}
