import type { PluginContext, PluginModule, Remote } from '@cyborg-harness/contracts';
import type { Editor, EditRequest, EditResult, GitV11 } from '@cyborg-plugins/contracts';
import { sendImage } from './image.ts';
import type { EditorData, ImageReply, ReadReply, TabInfo, ViewMessage, WriteReply } from './protocol.ts';
import { readTextLimited } from './read.ts';
import { createRemote, REMOTE_READ_ONLY } from './remote.ts';
import { RunApprovals } from './run-approvals.ts';
import { createRunner, type RunReply } from './run-file.ts';
import { hostOf, showNotRun, sweepTemp } from './run-host.ts';
import { checkJson } from './schema.ts';
import { createTerminal } from './terminal.ts';
import { baseName, cleanPath, lineOf } from './text.ts';
import { writeMarkdown } from './write-file.ts';

// Просмотр файлов: вкладки-документы с Monaco только на чтение, сравнение с HEAD (через `cyborg.git`), переход к строке, ссылки; окно редактора для `cyborg.editor`.
// Основа - `src/renderer/viewer.ts` и `fs:read` ai-cyborg, пилоты `viewer` и `editor` ядра. Запуск файла из просмотра (фича 18) - `run-file.ts`, команды действий (`cyborg.terminal`) - `terminal.ts`.
// Markdown (фича 16): рендер и правка живут в виде, запись существующего `.md` - `viewer.write` (`write-file.ts`), число несохранённых правок - `viewer.unsaved` (в `ctx.window.setUnsaved`), локальные картинки - `viewer.image` (`image.ts`).

/** Соответствие каналов владельца в ai-cyborg и команд плагина; проверяется тестом. */
export const CHANNELS = {
  'fs:read': 'viewer.read',
  'fs:write': 'viewer.write',
  'edits:unsaved': 'viewer.unsaved',
  'file:runnable': 'viewer.runnable',
  'file:run': 'viewer.run',
} as const;

/** Файл одобрений запуска в каталоге данных плагина (`userData/run-approvals.json` ai-cyborg). */
export const APPROVALS_FILE = 'run-approvals.json';

const FILE = 'file';
/** Предел числа несохранённого у ядра (`ctx.window.setUnsaved`). */
const MAX_UNSAVED = 10_000;
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const plugin: PluginModule = {
  activate(ctx: PluginContext) {
    const { fs } = ctx.os;
    const channel = ctx.views.channel('main');
    const remote = createRemote(ctx);
    /** Строка, к которой вид перейдёт один раз при показе вкладки (поиск открывает файл на найденной строке). */
    const lines = new Map<string, number>();
    let chain: Promise<unknown> = Promise.resolve();
    const serial = <T>(job: () => Promise<T>): Promise<T> => {
      const next = chain.then(job, job);
      chain = next.catch(() => undefined);
      return next;
    };
    const tell = (message: ViewMessage): void => void channel.post(message).catch(() => undefined);
    const git = (): Remote<GitV11> | undefined => ctx.contracts.get('cyborg.git', 1) as Remote<GitV11> | undefined;

    async function files(): Promise<{ doc: string; path: string; remote: boolean }[]> {
      const out: { doc: string; path: string; remote: boolean }[] = [];
      for (const d of await ctx.documents.list()) {
        const path = isRecord(d.data) && typeof d.data.path === 'string' ? d.data.path : undefined;
        if (d.type === FILE && path !== undefined) out.push({ doc: d.id, path, remote: isRecord(d.data) && d.data.remote === true });
      }
      return out;
    }

    // Открытие файла: тот же файл уже открыт - вкладка выбирается, а не дублируется. Права на путь у вызывающего проверяет ядро (`guard`).
    async function openDoc(path: string, line: number | undefined, far = false): Promise<{ doc: string }> {
      const doc =
        (await files()).find((f) => f.path === path)?.doc ??
        (await ctx.documents.open(FILE, {
          title: baseName(path),
          data: { path, ...(far && { remote: true }) },
        }));
      if (line !== undefined) lines.set(doc, line);
      await ctx.documents.reveal(doc).catch(() => undefined);
      tell({ type: 'reveal', doc });
      return { doc };
    }
    ctx.commands.register('viewer.open', (request) =>
      serial(async () => {
        const spec = isRecord(request) ? request : {};
        const path = cleanPath(spec.path, 'viewer.open');
        const line = lineOf(spec.line);
        const stat = await fs.stat(path);
        if (stat.kind !== 'file') throw new Error(`viewer.open: ${path} - не файл`);
        return openDoc(path, line);
      }),
    );
    // Файл клона на хосте удалённой сессии (FR-17006): путь хоста шлюзу ядра закрыт, поэтому команда без `guard` `fs.read`; вместо него - проверка, что путь лежит под клонами названной сессии
    // (`cyborg.sessions.list`), а чтение и границу клонов держит демон на хосте. Только для плагинов.
    ctx.commands.register('viewer.open-remote', (request) =>
      serial(async () => {
        const spec = isRecord(request) ? request : {};
        const path = cleanPath(spec.path, 'viewer.open-remote');
        if (typeof spec.resumeId !== 'string' || !(await remote.owns(spec.resumeId, path))) throw new Error('viewer.open-remote: путь не лежит в клонах этой удалённой сессии');
        return openDoc(path, lineOf(spec.line), true);
      }),
    );
    ctx.commands.register('viewer.tabs', async (): Promise<TabInfo[]> => {
      const list = await files();
      const tabs = list.map(({ doc, path, remote: far }): TabInfo => {
        const line = lines.get(doc);
        return { doc, path, title: baseName(path), ...(line !== undefined && { line }), ...(far && { remote: true }) };
      });
      lines.clear();
      return tabs;
    });
    ctx.commands.register('viewer.close-tab', async (doc) => {
      lines.delete(String(doc));
      await ctx.documents.close(String(doc));
      tell({ type: 'tabs' });
    });
    ctx.subscriptions.add(
      ctx.documents.onClose((doc) => {
        lines.delete(doc);
        tell({ type: 'tabs' });
      }),
    );

    // Канал `fs:read`: текст файла с пределами. Любой файл в `workspace`, а не только открытый: границу держит шлюз.
    ctx.commands.register('viewer.read', async (file): Promise<ReadReply> => {
      const path = cleanPath(file, 'viewer.read');
      const far = await remote.find(path);
      return far === undefined ? readTextLimited(fs, path) : remote.read(far.resumeId, path).catch((error: unknown) => ({ error: messageOf(error) }));
    });
    // Канал `fs:write` (FR-16004): перезапись существующего Markdown вида `{ file, content, base, force? }`. Записи идут по одной: сверка с диском и запись не перемежаются с другой записью плагина.
    ctx.commands.register('viewer.write', (request): Promise<WriteReply> => {
      const spec = isRecord(request) ? request : {};
      const checked = typeof spec.file === 'string' ? { ...spec, file: cleanPath(spec.file, 'viewer.write') } : spec;
      return serial(async () => (typeof checked.file === 'string' && (await remote.find(checked.file)) !== undefined ? { error: REMOTE_READ_ONLY } : writeMarkdown(fs, checked)));
    });
    // Канал `edits:unsaved` (`on`, FR-16006): вид сообщает, сколько файлов с несохранённой правкой, главная часть передаёт число ядру (`ctx.window.setUnsaved`), и ядро при закрытии окна,
    // выходе и смене воркспейса спрашивает человека. Выгрузка плагина и перезапуск хоста счёт снимают: при подъёме вид просят сообщить число заново (`resync`).
    // Ядро без `setUnsaved` (старше rc.4) число только запоминает.
    ctx.commands.register('viewer.unsaved', async (count): Promise<number> => {
      const n = typeof count === 'number' && Number.isInteger(count) && count > 0 ? Math.min(count, MAX_UNSAVED) : 0;
      if (typeof ctx.window.setUnsaved === 'function') await ctx.window.setUnsaved(n);
      return n;
    });
    tell({ type: 'resync' });
    // Картинка документа (FR-16002): путь уже посчитан видом внутри дерева документа, право читать его проверяет шлюз. Куски идут сообщениями, ответ - их число.
    ctx.commands.register('viewer.image', (file, id): Promise<ImageReply> => {
      if (typeof id !== 'string' || id === '' || id.length > 64) throw new Error('viewer.image: нужен идентификатор строкой');
      const path = cleanPath(file, 'viewer.image');
      return remote.find(path).then((far) => {
        if (far !== undefined) throw new Error(REMOTE_READ_ONLY);
        return sendImage(fs, (message) => channel.post(message), path, id);
      });
    });
    // Корень дерева файла для ссылок документа: корень репозитория по `cyborg.git`, без него - каталог файла.
    ctx.commands.register('viewer.root', async (file): Promise<string> => {
      const path = cleanPath(file, 'viewer.root');
      const dir = path.slice(0, path.lastIndexOf('/')) || '/';
      const far = await remote.find(path);
      if (far !== undefined) return (await remote.root(far.resumeId, dir).catch(() => null)) ?? dir;
      const g = git();
      if (typeof g?.root !== 'function') return dir;
      try {
        return (await g.root(dir)) ?? dir;
      } catch (error) {
        ctx.log(`корень ${dir}: ${messageOf(error)}`, 'warn');
        return dir;
      }
    });
    // Содержимое файла в HEAD: у `git` (канал `git:headContent`); без поставщика или члена - `null`, вид показывает файл без сравнения.
    ctx.commands.register('viewer.head', async (file): Promise<string | null> => {
      const path = cleanPath(file, 'viewer.head');
      const far = await remote.find(path);
      if (far !== undefined) return remote.head(far.resumeId, path).catch(() => null);
      const g = git();
      if (typeof g?.headContent !== 'function') return null;
      try {
        return await g.headContent(path);
      } catch (error) {
        ctx.log(`HEAD ${path}: ${messageOf(error)}`, 'warn');
        return null;
      }
    });

    // Ссылки из просмотра: только http и https; право `shell` называет те же схемы, а плагин сверяет адрес сам, до шлюза.
    ctx.commands.register('viewer.open-url', async (url) => {
      let parsed: URL;
      try {
        parsed = new URL(String(url));
      } catch {
        throw new Error('viewer.open-url: нужен адрес');
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error(`viewer.open-url: схема ${parsed.protocol} не открывается`);
      if (typeof ctx.os.shell?.openExternal !== 'function') throw new Error('viewer.open-url: нет права shell');
      await ctx.os.shell.openExternal(parsed.href);
    });
    // «Открыть в системе»: программой по умолчанию; исполняемый файл ядро не открывает.
    ctx.commands.register('viewer.open-system', async (file) => {
      if (typeof ctx.os.shell?.openPath !== 'function') throw new Error('viewer.open-system: нет права shell');
      const path = cleanPath(file, 'viewer.open-system');
      if ((await remote.find(path)) !== undefined) throw new Error(REMOTE_READ_ONLY);
      await ctx.os.shell.openPath(path);
    });

    // Запуск файла (фича 18): оба канала принимают только путь (FR-18009), остальное решает плагин. Команды закрыты другим плагинам: запускает человек из вида.
    // По контракту `cyborg.terminal` `runFile` спрашивает перед каждым запуском, без запомненных одобрений; пункт «Запустить в терминале» дерева идёт `runFileTrusted`
    // (только поставка) - тем же путём и с тем же хранилищем одобрений, что кнопка.
    const host = ctx.os.process === undefined ? undefined : hostOf(ctx);
    const runner = host === undefined ? undefined : createRunner(host);
    if (host !== undefined) void sweepTemp(ctx).catch((error: unknown) => ctx.log(`временные файлы запуска: ${messageOf(error)}`, 'warn'));
    const approvalsPath = `${ctx.os.paths.data}/${APPROVALS_FILE}`;
    const approvals = new RunApprovals(
      {
        read: () => fs.readText(approvalsPath).catch(() => undefined),
        write: async (text) => {
          await fs.mkdir(ctx.os.paths.data);
          await fs.writeText(approvalsPath, text);
        },
      },
      (message) => ctx.log(message, 'warn'),
    );
    const runnable = async (file: unknown): Promise<boolean> =>
      runner === undefined || (typeof file === 'string' && (await remote.find(file)) !== undefined) ? false : runner.runnable(file);
    ctx.commands.register('viewer.runnable', runnable);
    // Ошибка ответа и исключение показываются окном «Файл не запущен» (FR-18008); успех и отмена окна не просят.
    const runFile = async (file: unknown, asked = false): Promise<RunReply> => {
      if (runner === undefined) return { error: 'Запуск файла недоступен: нет права process' };
      if (typeof file === 'string' && (await remote.find(file)) !== undefined)
        return {
          error: 'Запуск файла недоступен: файл на хосте удалённой сессии',
        };
      let reply: RunReply;
      try {
        reply = await runner.run(file, approvals, asked);
      } catch (error) {
        reply = { error: messageOf(error) };
      }
      if ('error' in reply) await showNotRun(ctx, reply.error);
      return reply;
    };
    ctx.commands.register('viewer.run', (file) => runFile(file));
    if (host !== undefined)
      ctx.contracts.provide('cyborg.terminal', '1.1', {
        ...createTerminal(host),
        runnable,
        runFile: async (file: string) => void (await runFile(file, true)),
        runFileTrusted: async (file: string) => void (await runFile(file)),
      });

    // Проверка текста окна редактора: владелец схемы - вызвавший, проверяет плагин (вид схему не разбирает).
    ctx.commands.register('viewer.validate', (text, schema) => checkJson(String(text), isRecord(schema) ? schema : null));

    async function edit(request: unknown, validated: boolean): Promise<EditResult> {
      if (!isRecord(request) || typeof request.title !== 'string' || typeof request.text !== 'string') throw new Error('cyborg.editor: нужны title и text строками');
      const language = request.language === 'json' || request.language === 'markdown' ? request.language : 'text';
      if (validated && !isRecord(request.schema)) throw new Error('cyborg.editor.openWithValidation: нужна схема объектом');
      const data: EditorData = { title: request.title, text: request.text, language, schema: validated ? (request.schema as Record<string, unknown>) : null };
      const answer = await ctx.views.modal('editor', { title: request.title, data, size: { width: 900, height: 640 } });
      return isRecord(answer) && answer.saved === true && typeof answer.text === 'string' ? { saved: true, text: answer.text } : { saved: false };
    }
    const editor: Editor = {
      open: (request: EditRequest) => edit(request, false),
      openWithValidation: (request) => edit(request, true),
    };
    ctx.contracts.provide('cyborg.editor', '1.0', editor);
    return undefined;
  },
};

export default plugin;
