// Плагин viewer: состав и права, команды открытия (вкладка-документ, повторное открытие, переход к строке, закрытие), сравнение с HEAD через `cyborg.git`, ссылки и «Открыть в системе».

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { checkPlugin } from "@cyborg-harness/core/plugin-check";
import { CHANNELS } from "../index.ts";
import {
  DISPLAY_VARS,
  EXEC_SCRIPT,
  EXEC_TAG,
  HASH_SCRIPT,
  HASH_TAG,
  WHICH_SCRIPT,
  WHICH_TAG,
} from "../run-host.ts";
import { MAC_SCRIPT, RUN_SCRIPT, TERMINALS } from "../run-text.ts";
import type { TabInfo } from "../protocol.ts";
import { PLUGIN_DIR, pause, repo, rig, until } from "./kit.ts";

const manifest = JSON.parse(
  readFileSync(path.join(PLUGIN_DIR, "manifest.json"), "utf8"),
) as {
  permissions: Record<string, unknown[]>;
  commands: Record<string, { callers?: string; guard?: unknown }>;
  provides: Record<string, string>;
  optional: Record<string, string>;
  requires?: unknown;
  ui: { views: Record<string, { area: string }>; inlineStyles?: boolean };
  documents: Record<string, { area: string }>;
};

const tabs = (t: {
  run: (c: string, ...a: unknown[]) => Promise<unknown>;
}): Promise<TabInfo[]> => t.run("viewer.tabs") as Promise<TabInfo[]>;

describe("плагин viewer: состав", () => {
  it("проверка состава без замечаний; права - читать и писать workspace (без workspace.git) и открывать в системе http, https и файлы workspace; pty нет", async () => {
    const report = await checkPlugin(PLUGIN_DIR, {
      ignore: ["dist"],
      declarationPackages: ["@cyborg-plugins/contracts"],
    });
    assert.deepEqual(report.problems, []);
    assert.deepEqual(Object.keys(manifest.permissions).sort(), [
      "env",
      "fs.read",
      "fs.write",
      "process",
      "shell",
    ]);
    assert.deepEqual(manifest.permissions["fs.read"], ["workspace"]);
    assert.deepEqual(
      manifest.permissions["fs.write"],
      ["workspace"],
      "запись в workspace, но не в .git: workspace.git не названо",
    );
    assert.deepEqual(manifest.permissions["shell"], [
      "workspace",
      "http:",
      "https:",
    ]);
    assert.equal(manifest.permissions["pty"], undefined);
  });

  it("право process - ровно эти программы с закреплёнными аргументами: osascript с постоянным скриптом, три скрипта sh и девять эмуляторов; тексты равны константам кода", () => {
    const rules = manifest.permissions["process"] as {
      program: string;
      args: string[];
      env?: string[];
    }[];
    assert.deepEqual(rules[0], {
      program: "osascript",
      args: [
        ...MAC_SCRIPT.flatMap((l) => ["-e", l]),
        "/bin/sh",
        "-c",
        RUN_SCRIPT,
        "cyborg-run",
      ],
    });
    assert.deepEqual(rules.slice(1, 4), [
      { program: "sh", args: ["-c", WHICH_SCRIPT, WHICH_TAG] },
      { program: "sh", args: ["-c", EXEC_SCRIPT, EXEC_TAG] },
      { program: "sh", args: ["-c", HASH_SCRIPT, HASH_TAG] },
    ]);
    assert.deepEqual(
      rules.slice(4),
      TERMINALS.map((t) => ({ program: t, args: [], env: [...DISPLAY_VARS] })),
    );
    assert.equal(rules.length, 4 + TERMINALS.length);
    assert.deepEqual(
      manifest.permissions["env"],
      ["SHELL", ...DISPLAY_VARS],
      "читаются только оболочка и переменные показа",
    );
  });

  it("скрипты sh не содержат подстановки пользовательских данных: имя приходит только как $1", () => {
    for (const script of [WHICH_SCRIPT, EXEC_SCRIPT, HASH_SCRIPT]) {
      assert.ok(script.includes('"$1"'), script);
      assert.doesNotMatch(script, /\$\{?[2-9@*]/, script);
    }
  });

  it("отдаёт cyborg.editor 1.0, git берёт необязательно (без него вид без сравнения); соседей не требует", () => {
    assert.deepEqual(manifest.provides, { "cyborg.editor": "1.0" });
    assert.deepEqual(
      manifest.optional,
      { "cyborg.git": "^1", "cyborg.sessions": "^1" },
      "сессии - необязательно: клоны удалённой вкладки (FR-17006)",
    );
    assert.equal(manifest.requires, undefined);
  });

  it("открыта плагинам только команда открытия, и с проверкой права читать путь у вызывающего; остальные - человеку (виду)", () => {
    const open = Object.entries(manifest.commands).filter(
      ([, spec]) => spec.callers === "plugins",
    );
    assert.deepEqual(
      open.map(([name]) => name),
      ["viewer.open", "viewer.open-remote"],
    );
    assert.deepEqual(manifest.commands["viewer.open"]?.guard, {
      "fs.read": "0.path",
    });
    // Путь хоста шлюзу закрыт: у `viewer.open-remote` права читать путь нет, зато плагин сверяет путь с клонами названной сессии (`cyborg.sessions.list`) и читает через демон (только чтение).
    assert.equal(manifest.commands["viewer.open-remote"]?.guard, undefined);
  });

  it("вид один в основной области, окно редактора - модальное; инлайн-стили разрешены (Monaco); документ - вкладка файла в основной области", () => {
    assert.equal(manifest.ui.views["main"]?.area, "main");
    assert.equal(manifest.ui.views["editor"]?.area, "modal");
    assert.equal(manifest.ui.inlineStyles, true);
    assert.equal(manifest.documents["file"]?.area, "main");
  });

  it("каналы fs:read, fs:write, edits:unsaved, file:runnable и file:run владеет viewer: команды есть в манифесте, у запуска один аргумент - путь, и они закрыты другим плагинам", () => {
    assert.deepEqual(CHANNELS, {
      "fs:read": "viewer.read",
      "fs:write": "viewer.write",
      "edits:unsaved": "viewer.unsaved",
      "file:runnable": "viewer.runnable",
      "file:run": "viewer.run",
    });
    for (const command of ["viewer.runnable", "viewer.run"]) {
      assert.deepEqual(
        manifest.commands[command],
        { args: ["string"] },
        command,
      );
    }
    for (const command of Object.values(CHANNELS))
      assert.ok(manifest.commands[command], command);
  });
});

describe("viewer.open: вкладки-документы", () => {
  it("файл открывается вкладкой с именем файла; вид получает сообщение показать её; список вкладок называет путь", async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const file = r.write("src/a.ts", "let a = 1;\n");
    const { doc } = (await t.reader
      .ctx()
      .commands.run("viewer.open", { path: file })) as { doc: string };
    assert.deepEqual(await tabs(t), [{ doc, path: file, title: "a.ts" }]);
    assert.equal(t.kernel.documents.length, 1);
    assert.equal(t.kernel.documents[0]?.type, "file");
    await until("сообщение виду", () =>
      t.sent.some(
        (m) =>
          (m as { type?: string }).type === "reveal" &&
          (m as { doc?: string }).doc === doc,
      ),
    );
    t.clean();
  });

  it("тот же файл вторым открытием не дублируется (даже при гонке), другой файл - вторая вкладка", async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const a = r.write("a.txt");
    const b = r.write("b.txt");
    const run = t.reader.ctx().commands.run;
    const [one, two] = (await Promise.all([
      run("viewer.open", { path: a }),
      run("viewer.open", { path: a }),
    ])) as { doc: string }[];
    assert.equal(one?.doc, two?.doc);
    await run("viewer.open", { path: b });
    assert.deepEqual(
      (await tabs(t)).map((x) => x.title),
      ["a.txt", "b.txt"],
    );
    t.clean();
  });

  it("переход к строке: строка идёт со вкладкой один раз, повторный запрос вкладок её уже не несёт; плохая строка отбрасывается", async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const file = r.write("a.txt", "1\n2\n3\n");
    const run = t.reader.ctx().commands.run;
    await run("viewer.open", { path: file, line: 3 });
    assert.equal((await tabs(t))[0]?.line, 3);
    assert.equal((await tabs(t))[0]?.line, undefined, "строка отдана один раз");
    for (const bad of [0, -2, 1.5 - 3, Number.NaN, "7", null]) {
      await run("viewer.open", { path: file, line: bad });
      assert.equal((await tabs(t))[0]?.line, undefined, String(bad));
    }
    await run("viewer.open", { path: file, line: 2.9 });
    assert.equal(
      (await tabs(t))[0]?.line,
      2,
      "дробная строка округляется вниз",
    );
    t.clean();
  });

  it("закрытие вкладки командой и человеком: документ уходит, вид получает сообщение", async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const run = t.reader.ctx().commands.run;
    const a = (await run("viewer.open", { path: r.write("a.txt") })) as {
      doc: string;
    };
    const b = (await run("viewer.open", { path: r.write("b.txt") })) as {
      doc: string;
    };
    t.sent.length = 0;
    await t.run("viewer.close-tab", a.doc);
    assert.deepEqual(
      (await tabs(t)).map((x) => x.doc),
      [b.doc],
    );
    assert.ok(t.sent.some((m) => (m as { type?: string }).type === "tabs"));
    t.sent.length = 0;
    await t.kernel.closeDocument(b.doc);
    await until("сообщение о закрытии", () =>
      t.sent.some((m) => (m as { type?: string }).type === "tabs"),
    );
    assert.deepEqual(await tabs(t), []);
    t.clean();
  });

  it("каталог, несуществующий файл, относительный путь и путь с «..» не открываются; вкладка не создаётся", async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    mkdirSync(path.join(r.dir, "dir"));
    const run = t.reader.ctx().commands.run;
    await assert.rejects(
      async () => run("viewer.open", { path: path.join(r.dir, "dir") }),
      /не файл/,
    );
    await assert.rejects(async () =>
      run("viewer.open", { path: path.join(r.dir, "нет.txt") }),
    );
    await assert.rejects(
      async () => run("viewer.open", { path: "a.txt" }),
      /absolute|абсолютн|Invalid|path/i,
    );
    await assert.rejects(async () =>
      run("viewer.open", { path: `${r.dir}/../x` }),
    );
    assert.deepEqual(await tabs(t), []);
  });
});

describe("viewer.open: права вызывающего (guard)", () => {
  it("плагин без права читать workspace файл не открывает; плагин с правом - только в пределах workspace", async () => {
    using r = repo();
    using other = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const inside = r.write("a.txt");
    const outside = other.write("secret.txt", "тайна");
    await assert.rejects(async () =>
      t.blind.ctx().commands.run("viewer.open", { path: inside }),
    );
    await assert.rejects(async () =>
      t.reader.ctx().commands.run("viewer.open", { path: outside }),
    );
    assert.deepEqual(await tabs(t), [], "отказанный вызов вкладку не создаёт");
    assert.ok(
      t.kernel.journal.some(
        (e) => e.kind === "denied" && e.pluginId === "blind",
      ),
      "отказ записан в журнал вызывающего",
    );
    await t.reader.ctx().commands.run("viewer.open", { path: inside });
    assert.equal((await tabs(t)).length, 1);
  });
});

describe("viewer.head: сравнение с HEAD через cyborg.git", () => {
  it("изменённый файл - текст из HEAD; новый, вне репозитория и двоичный - null", async () => {
    using r = repo();
    await using t = await rig();
    const tracked = r.write("a.txt", "было\n");
    const bin = r.write("b.bin", Buffer.from([0, 1, 2, 3]));
    r.git("add", ".");
    r.git("commit", "-m", "первый");
    r.write("a.txt", "стало\n");
    const fresh = r.write("new.txt", "новый\n");
    await t.setProject([r.dir]);
    assert.equal(await t.run("viewer.head", tracked), "было\n");
    assert.equal(await t.run("viewer.head", fresh), null);
    assert.equal(await t.run("viewer.head", bin), null);
    t.clean();
  });

  it("без плагина git сравнения нет: null, вызов не падает", async () => {
    using r = repo();
    await using t = await rig({ noGit: true });
    const file = r.write("a.txt", "x\n");
    r.git("add", ".");
    r.git("commit", "-m", "первый");
    await t.setProject([r.dir]);
    assert.equal(await t.run("viewer.head", file), null);
    assert.equal(
      ((await t.run("viewer.read", file)) as { content: string }).content,
      "x\n",
    );
  });
});

describe("ссылки и «Открыть в системе»", () => {
  const shell = () => {
    const calls: { kind: "url" | "path"; value: string }[] = [];
    return {
      calls,
      os: {
        shell: {
          openPath: async (p: string) =>
            void calls.push({ kind: "path", value: p }),
          openExternal: async (u: string) =>
            void calls.push({ kind: "url", value: u }),
        },
      },
    };
  };

  it("http и https открываются программой ОС; остальные схемы отклоняются до шлюза", async () => {
    const s = shell();
    await using t = await rig({ os: s.os });
    await t.run("viewer.open-url", "https://example.org/a?b=1#c");
    await t.run("viewer.open-url", "http://example.org/");
    assert.deepEqual(
      s.calls.map((c) => c.value),
      ["https://example.org/a?b=1#c", "http://example.org/"],
    );
    for (const bad of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "ssh://host",
      "mailto:a@b.c",
      "не адрес",
      "data:text/html,x",
    ]) {
      await assert.rejects(
        async () => t.run("viewer.open-url", bad),
        /viewer\.open-url/,
        bad,
      );
    }
    assert.equal(s.calls.length, 2, "отклонённые адреса до ОС не дошли");
  });

  it("«Открыть в системе» - абсолютный путь внутри workspace", async () => {
    using r = repo();
    const s = shell();
    await using t = await rig({ os: s.os });
    await t.setProject([r.dir]);
    const file = r.write("doc.pdf", "x");
    await t.run("viewer.open-system", file);
    assert.deepEqual(s.calls, [{ kind: "path", value: file }]);
    await assert.rejects(
      async () => t.run("viewer.open-system", "doc.pdf"),
      /viewer\.open-system/,
    );
    await pause(10);
  });
});
