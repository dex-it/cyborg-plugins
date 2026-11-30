import type {
  Disposable,
  OsFs,
  PluginContext,
  Remote,
  Sessions,
  TreeMark,
  TreeMarkKind,
} from "@cyborg-harness/contracts";

// Удалённые клоны (FR-17006, M-05d): вкладка удалённой сессии и каталоги её клонов приходят от `cyborg.sessions` 1.4 (`list`, `active`, `SessionInfo.remote`), а читает их команда
// `remote-sessions.fs` (только чтение, границу клонов держит демон на хосте). Пути хоста плагин не разбирает: корни берутся из `remote.roots` как есть.

/** Удалённая вкладка: идентификатор сессии у `sessions`, подпись, сессия на хосте и каталоги клонов (первый - рабочий). */
export interface RemoteTab {
  readonly id: string;
  readonly title: string;
  readonly resumeId: string;
  readonly roots: readonly string[];
}

export interface RemoteHit {
  readonly resumeId: string;
  readonly root: string;
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
const underRoot = (root: string, path: string): boolean =>
  path === root || path.startsWith(`${root.replace(/\/+$/, "")}/`);

export interface RemoteSide {
  /** Перечитывает вкладки и активную сессию; поставщик без `list` (до 1.4) - вкладок нет. */
  refresh(): Promise<void>;
  readonly tabs: readonly RemoteTab[];
  /** Id активной сессии, если её вкладка удалённая. */
  activeRemote(): string | null;
  /** Какому клону принадлежит путь (по последнему `refresh`); не удалённый - `undefined`. */
  find(path: string): RemoteHit | undefined;
  /** Файловая операция над клонами сессии. */
  call(resumeId: string, op: string, path: string): Promise<unknown>;
  /** `fs` плагина, у которого пути клонов читает демон на хосте, а остальные идут как были. */
  route(fs: OsFs): OsFs;
  branch(root: string): Promise<string | null> | undefined;
  marks(root: string): Promise<TreeMark[]> | undefined;
}

const KINDS: Record<string, TreeMarkKind> = {
  M: "modified",
  A: "added",
  C: "added",
  D: "deleted",
  R: "renamed",
  U: "conflict",
  "?": "untracked",
};

export function createRemote(ctx: PluginContext): RemoteSide {
  let tabs: RemoteTab[] = [];
  let active: string | null = null;
  const sessions = (): Remote<Sessions> | undefined =>
    ctx.contracts.get("cyborg.sessions", 1) as Remote<Sessions> | undefined;

  const find = (path: string): RemoteHit | undefined => {
    for (const tab of tabs)
      for (const root of tab.roots)
        if (underRoot(root, path)) return { resumeId: tab.resumeId, root };
    return undefined;
  };
  const call = (resumeId: string, op: string, path: string): Promise<unknown> =>
    ctx.commands.run("remote-sessions.fs", resumeId, op, path);
  const notFound = (path: string): Error =>
    Object.assign(new Error(`нет пути ${path}`), { code: "NotFound" });

  async function listOf(
    hit: RemoteHit,
    dir: string,
  ): Promise<{ name: string; isDir: boolean }[]> {
    const value = await call(hit.resumeId, "list", dir);
    if (!Array.isArray(value))
      throw Object.assign(
        new Error(
          typeof (value as { error?: unknown } | null)?.error === "string"
            ? (value as { error: string }).error
            : `нет каталога ${dir}`,
        ),
        { code: "NotFound" },
      );
    return value
      .filter(
        (e): e is { name: string; isDir: boolean } =>
          typeof e?.name === "string",
      )
      .map((e) => ({ name: e.name, isDir: e.isDir === true }));
  }

  return {
    async refresh() {
      const s = sessions();
      if (typeof s?.list !== "function") {
        tabs = [];
        active = null;
        return;
      }
      try {
        const all = await s.list();
        tabs = all.flatMap((i) =>
          i.remote === undefined
            ? []
            : [
                {
                  id: i.id,
                  title: i.title,
                  resumeId: i.remote.resumeId,
                  roots: [...i.remote.roots],
                },
              ],
        );
        active = typeof s.active === "function" ? await s.active() : null;
      } catch (error) {
        ctx.log(`cyborg.sessions.list: ${messageOf(error)}`, "warn");
      }
    },
    get tabs() {
      return tabs;
    },
    activeRemote: () =>
      active !== null && tabs.some((t) => t.id === active) ? active : null,
    find,
    call,
    route(fs) {
      const over: Partial<OsFs> = {
        async list(dir) {
          const hit = find(dir);
          if (hit === undefined) return fs.list(dir);
          return (await listOf(hit, dir)).map(
            (e) =>
              ({ name: e.name, kind: e.isDir ? "dir" : "file" }) as Awaited<
                ReturnType<OsFs["list"]>
              >[number],
          );
        },
        async stat(path) {
          const hit = find(path);
          if (hit === undefined) return fs.stat(path);
          const clean = path.replace(/\/+$/, "");
          if (hit.root.replace(/\/+$/, "") === clean)
            return { kind: "dir", size: 0, mtimeMs: 0 } as Awaited<
              ReturnType<OsFs["stat"]>
            >;
          const cut = clean.lastIndexOf("/");
          const entry = (await listOf(hit, clean.slice(0, cut) || "/")).find(
            (e) => e.name === clean.slice(cut + 1),
          );
          if (entry === undefined) throw notFound(path);
          return {
            kind: entry.isDir ? "dir" : "file",
            size: 0,
            mtimeMs: 0,
          } as Awaited<ReturnType<OsFs["stat"]>>;
        },
        // Слежения за хостом нет: дерево клона обновляет кнопка «Обновить» и перечитывание при открытии.
        async watch(path, listener, onClose, options): Promise<Disposable> {
          if (find(path) === undefined)
            return fs.watch(path, listener, onClose, options);
          return { dispose() {} };
        },
        async realpath(path) {
          return find(path) === undefined ? fs.realpath(path) : path;
        },
      };
      // Обёртка - новый объект: у `ctx.os.fs` члены заморожены, подменить их на месте нельзя.
      const routed: Record<string, unknown> = {};
      for (const key of Object.keys(fs)) {
        const value = (fs as unknown as Record<string, unknown>)[key];
        routed[key] =
          typeof value === "function"
            ? (value as (...a: unknown[]) => unknown).bind(fs)
            : value;
      }
      return Object.assign(routed, over) as unknown as OsFs;
    },
    branch(root) {
      const hit = find(root);
      if (hit === undefined) return undefined;
      return call(hit.resumeId, "branch", root).then((v) =>
        typeof v === "string" && v !== "" ? v : null,
      );
    },
    marks(root) {
      const hit = find(root);
      if (hit === undefined) return undefined;
      return call(hit.resumeId, "status", root).then((v) => {
        if (typeof v !== "object" || v === null) return [];
        return Object.entries(v as Record<string, unknown>).flatMap(
          ([path, code]) => {
            const kind = typeof code === "string" ? KINDS[code] : undefined;
            return kind === undefined ? [] : [{ path, kind }];
          },
        );
      });
    },
  };
}
