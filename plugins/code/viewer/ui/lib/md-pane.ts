import type { AskDialog } from '@cyborg-harness/contracts';
import type { MdLink } from '../../md-links.ts';
import type { ReadReply, WriteReply } from '../../protocol.ts';
import { baseName } from '../../text.ts';
import { cy, el } from './dom.ts';
import type { CodeFactory, CodeOptions, CodeView, MarkdownKit, MdDoc, TextEditor } from './ports.ts';

// Вкладка Markdown (`src/renderer/md-viewer.ts` ai-cyborg, фича 16): по умолчанию отрендеренный документ, изменённый против HEAD - по кнопке сравнением, по кнопке «Править» - исходник
// в редакторе с сохранением по Ctrl/Cmd+S. Данные и запись - у главной части (`viewer.read`, `viewer.head`, `viewer.write`), вопросы человеку - диалоги ядра вместо `confirm` и `alert`.

const BOM = '﻿';
// Редактор отбрасывает BOM файла: без возврата сохранение меняло бы файл сверх правки.
const withBom = (text: string, base: string): string => (base.startsWith(BOM) && !text.startsWith(BOM) ? BOM + text : text);
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const dirOf = (file: string): string => file.slice(0, file.lastIndexOf('/')) || '/';

function setDisabled(button: HTMLElement, disabled: boolean): void {
  (button as HTMLElement & { disabled: boolean }).disabled = disabled;
  if (disabled) button.setAttribute('disabled', '');
  else button.removeAttribute('disabled');
}

export interface MdPaneDeps {
  readonly path: string;
  /** Тело вкладки: документ, сравнение или редактор. */
  readonly body: HTMLElement;
  readonly kit: MarkdownKit;
  /** Просмотр с сравнением (изменённый против HEAD файл). */
  readonly code: CodeFactory;
  readonly codeOptions: () => Omit<CodeOptions, 'path'>;
  /** Ждётся перед `code` и `kit.edit`: редактор грузится по требованию. */
  readonly ready: () => Promise<void>;
  readonly run: <T>(command: string, ...args: unknown[]) => Promise<T>;
  readonly ask: (spec: AskDialog) => Promise<string | undefined>;
  /** Ссылка документа на сайт или файл: куда её вести, решает вид. */
  readonly open: (link: Exclude<MdLink, { kind: 'anchor' | 'none' }>) => void;
  /** Локальная картинка документа: адрес `data:` по абсолютному пути. */
  readonly image: (path: string) => Promise<string>;
  /** Несохранённая правка появилась или исчезла. */
  readonly dirtyChanged: () => void;
  /** Ошибка, которую показывает строка вида. */
  readonly fail: (error: unknown) => void;
  /** Подпись сочетания сохранения для подсказок. */
  readonly saveKey: string;
  readonly dark: () => boolean;
  readonly fontFamily: string | undefined;
}

export class MarkdownPane {
  /** Кнопки шапки: «Править», «Сравнение», «Сохранить», «Готово». */
  readonly actions = el('span', { className: 'file-actions' });
  private doc: MdDoc | undefined;
  private code: CodeView | undefined;
  private editor: TextEditor | undefined;
  /** Чем показан файл вне правки; правка, закрывшись, возвращает этот же вид. */
  private mode: 'doc' | 'diff' = 'doc';
  /** Содержимое диска, от которого идёт правка; null - файл не прочитан. */
  private base: string | null = null;
  /** Версия в HEAD; null - файла в HEAD нет либо он не в git. */
  private head: string | null = null;
  private root: string | undefined;
  /** Текст редактора на момент последнего чтения или сохранения: от него считается «не сохранено». */
  private savedValue = '';
  private wasDirty = false;
  private saving = false;
  private muted = false;
  private disposed = false;
  private ticket = 0;
  private saveButton: HTMLElement | undefined;
  private mark: HTMLElement | undefined;
  private loading: Promise<void> = Promise.resolve();

  private readonly deps: MdPaneDeps;

  constructor(deps: MdPaneDeps) {
    this.deps = deps;
  }

  private get name(): string {
    return baseName(this.deps.path);
  }

  private get changedFromHead(): boolean {
    return this.head !== null && this.base !== null && this.head !== this.base;
  }

  get dirty(): boolean {
    return this.editor !== undefined && this.editor.getValue() !== this.savedValue;
  }

  get editing(): boolean {
    return this.editor !== undefined;
  }

  load(): Promise<void> {
    this.loading = this.read();
    return this.loading;
  }

  /** Строка есть только у исходника: переход к ней (из поиска) открывает правку. */
  async reveal(line: number): Promise<void> {
    await this.loading;
    if (!this.editor) await this.edit();
    this.editor?.reveal?.(line);
  }

  private async read(): Promise<void> {
    const ticket = ++this.ticket;
    const { path, run } = this.deps;
    const [result, head, root] = await Promise.all([
      run<ReadReply>('viewer.read', path),
      run<string | null>('viewer.head', path).catch(() => null),
      this.root !== undefined ? Promise.resolve(this.root) : run<string>('viewer.root', path).catch(() => dirOf(path)),
    ]);
    if (this.disposed || ticket !== this.ticket) return;
    this.root = root;
    const sameHead = head === this.head;
    this.head = head;
    if (this.editor) {
      // Несохранённая правка не затирается: расхождение с диском всплывёт вопросом при сохранении.
      if (result.content !== undefined && result.content !== this.base && !this.dirty) this.reset(result.content);
      return;
    }
    if (result.content === undefined) {
      this.base = null;
      this.drop();
      this.deps.body.replaceChildren(el('div', { className: 'file-error', textContent: result.error ?? 'Файл не прочитан' }));
      this.showActions();
      return;
    }
    const shown = this.mode === 'diff' ? this.code !== undefined : this.doc !== undefined;
    if (shown && sameHead && result.content === this.base) return;
    this.base = result.content;
    this.present();
  }

  /** Вид вне правки: документ либо сравнение; файл сравнялся с HEAD - сравнивать нечего, показан документ. */
  private present(): void {
    const { body, path } = this.deps;
    if (this.base === null) return;
    if (!this.changedFromHead) this.mode = 'doc';
    if (this.mode === 'doc') {
      this.code?.dispose();
      this.code = undefined;
      const scroll = this.doc?.node.scrollTop ?? 0;
      this.doc?.dispose();
      const doc = this.deps.kit.render(this.base, { path, root: this.root ?? dirOf(path), onLink: (link) => this.deps.open(link), image: this.deps.image });
      body.replaceChildren(doc.node);
      doc.node.scrollTop = scroll;
      this.doc = doc;
    } else if (this.head !== null) {
      this.doc?.dispose();
      this.doc = undefined;
      if (!this.code) {
        body.replaceChildren();
        this.code = this.deps.code(body, { ...this.deps.codeOptions(), path });
      }
      this.code.show(this.base, this.head);
    }
    this.showActions();
  }

  private async toggleDiff(): Promise<void> {
    if (this.mode === 'doc') await this.deps.ready();
    if (this.disposed || this.editor) return;
    this.mode = this.mode === 'doc' ? 'diff' : 'doc';
    this.present();
  }

  async edit(): Promise<void> {
    if (this.editor) return;
    const { path, body, run } = this.deps;
    const [result] = await Promise.all([run<ReadReply>('viewer.read', path), this.deps.ready()]);
    if (this.disposed || this.editor) return;
    if (result.content === undefined) {
      this.deps.fail(`Файл «${this.name}» не прочитан: ${result.error ?? ''}`);
      return;
    }
    this.base = result.content;
    this.drop();
    body.replaceChildren();
    const editor = this.deps.kit.edit(body, { text: result.content, language: 'markdown', dark: this.deps.dark(), fontFamily: this.deps.fontFamily });
    this.editor = editor;
    this.savedValue = editor.getValue();
    editor.onChange(() => this.changed());
    editor.onSave(() => void this.save());
    this.showActions();
    editor.focus();
  }

  /** Назад к документу либо сравнению; несохранённая правка теряется только с согласия. */
  async done(): Promise<void> {
    if (this.dirty) {
      const answer = await this.deps.ask({
        kind: 'ask',
        title: `Выйти из правки «${this.name}» без сохранения?`,
        message: 'Правка будет потеряна.',
        buttons: [
          { id: 'keep', label: 'Продолжить правку' },
          { id: 'discard', label: 'Выйти без сохранения' },
        ],
      });
      if (answer !== 'discard' || this.disposed) return;
    }
    this.closeEditor();
    void this.load();
  }

  /** Сохранение по кнопке и Ctrl/Cmd+S; `true`, если файл записан. */
  async save(force = false): Promise<boolean> {
    const { path, run } = this.deps;
    if (!this.editor || this.base === null || this.saving) return false;
    const value = this.editor.getValue();
    const content = withBom(value, this.base);
    this.saving = true;
    let reply: WriteReply;
    try {
      reply = await run<WriteReply>('viewer.write', { file: path, content, base: this.base, force });
    } catch (error) {
      reply = { error: messageOf(error) };
    } finally {
      this.saving = false;
    }
    if (this.disposed) return false;
    if ('saved' in reply) {
      this.base = content;
      this.savedValue = value;
      this.changed();
      return true;
    }
    if ('error' in reply) {
      this.deps.fail(`«${this.name}» не сохранён: ${reply.error}`);
      return false;
    }
    return this.resolveConflict();
  }

  /** Файл изменён на диске после начала правки (FR-16005): без согласия человека не перезаписан. */
  private async resolveConflict(): Promise<boolean> {
    const answer = await this.deps.ask({
      kind: 'ask',
      title: `Файл «${this.name}» изменён на диске`,
      message: 'Файл изменился после начала правки. Перезаписать его вашей правкой или загрузить версию с диска (правка будет потеряна)?',
      buttons: [
        { id: 'cancel', label: 'Отмена' },
        { id: 'reload', label: 'Загрузить с диска' },
        { id: 'overwrite', label: 'Перезаписать' },
      ],
    });
    if (this.disposed) return false;
    if (answer === 'overwrite') return this.save(true);
    if (answer === 'reload') {
      const fresh = await this.deps.run<ReadReply>('viewer.read', this.deps.path).catch((error: unknown) => ({ error: messageOf(error) }) as ReadReply);
      if (fresh.content !== undefined && this.editor) this.reset(fresh.content);
      else if (fresh.content === undefined) this.deps.fail(`Файл «${this.name}» не прочитан: ${fresh.error ?? ''}`);
    }
    return false;
  }

  /** Закрытие вкладки кнопкой: несохранённая правка не теряется молча; `false` - вкладку закрывать не надо. */
  async confirmClose(): Promise<boolean> {
    if (!this.dirty) return true;
    const answer = await this.deps.ask({
      kind: 'ask',
      title: `В «${this.name}» несохранённая правка`,
      message: 'Сохранить её перед закрытием вкладки?',
      buttons: [
        { id: 'cancel', label: 'Отмена' },
        { id: 'discard', label: 'Не сохранять' },
        { id: 'save', label: 'Сохранить' },
      ],
    });
    if (answer === 'discard') {
      this.closeEditor();
      return true;
    }
    if (answer === 'save') return this.save();
    return false;
  }

  /**
   * Вкладку закрыл не вид (человек из окна): правки не отбросить молча. Вопрос про сохранение; Escape - сохранить (запись всё равно идёт через вопрос о конфликте, потерянную правку не вернуть).
   * Редактор остаётся жить, пока идёт запись.
   */
  async closedElsewhere(): Promise<void> {
    if (this.dirty) {
      const answer = await this.deps.ask({
        kind: 'ask',
        title: `В «${this.name}» несохранённая правка`,
        message: 'Вкладка закрыта. Сохранить правку в файл?',
        buttons: [
          { id: 'discard', label: 'Отбросить' },
          { id: 'save', label: 'Сохранить' },
        ],
      });
      if (answer !== 'discard') await this.save();
    }
    this.dispose();
  }

  private reset(content: string): void {
    const editor = this.editor;
    if (!editor) return;
    this.base = content;
    this.muted = true;
    try {
      editor.setValue(content);
      this.savedValue = editor.getValue();
    } finally {
      this.muted = false;
    }
    this.changed();
  }

  private changed(): void {
    if (this.muted) return;
    const dirty = this.dirty;
    if (this.saveButton) setDisabled(this.saveButton, !dirty);
    if (this.mark) this.mark.hidden = !dirty;
    if (dirty === this.wasDirty) return;
    this.wasDirty = dirty;
    this.deps.dirtyChanged();
  }

  private showActions(): void {
    this.saveButton = undefined;
    this.mark = undefined;
    if (this.editor) {
      const mark = el('span', { className: 'file-unsaved', textContent: 'не сохранено' });
      const save = cy('cy-button', { id: 'md-save', textContent: 'Сохранить', variant: 'primary' });
      save.setAttribute('variant', 'primary');
      save.title = this.deps.saveKey;
      save.addEventListener('click', () => void this.save());
      const done = cy('cy-button', { id: 'md-done', textContent: 'Готово' });
      done.title = this.mode === 'diff' ? 'Вернуться к сравнению с HEAD' : 'Вернуться к просмотру документа';
      done.addEventListener('click', () => void this.done());
      this.mark = mark;
      this.saveButton = save;
      this.actions.replaceChildren(mark, save, done);
      this.changed();
    } else if (this.base !== null) {
      const edit = cy('cy-button', { id: 'md-edit', textContent: 'Править' });
      edit.title = `Править исходник; ${this.deps.saveKey} - сохранить`;
      edit.addEventListener('click', () => void this.edit().catch((e: unknown) => this.deps.fail(e)));
      if (this.changedFromHead) {
        const diff = this.mode === 'diff';
        const toggle = cy('cy-button', { id: 'md-diff', textContent: diff ? 'Документ' : 'Сравнение' });
        toggle.title = diff ? 'Показать отрендеренный документ' : 'Сравнить с версией в HEAD';
        toggle.addEventListener('click', () => void this.toggleDiff().catch((e: unknown) => this.deps.fail(e)));
        this.actions.replaceChildren(toggle, edit);
      } else this.actions.replaceChildren(edit);
    } else this.actions.replaceChildren();
  }

  private drop(): void {
    this.doc?.dispose();
    this.doc = undefined;
    this.code?.dispose();
    this.code = undefined;
  }

  private closeEditor(): void {
    const editor = this.editor;
    this.editor = undefined;
    editor?.dispose();
    this.changed();
  }

  setDark(dark: boolean): void {
    this.code?.setDark(dark);
    this.editor?.setDark(dark);
  }

  dispose(): void {
    this.disposed = true;
    this.closeEditor();
    this.drop();
  }
}
