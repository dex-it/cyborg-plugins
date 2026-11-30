// FR-17006 (M-05d): просмотр файла клона удалённой вкладки. Ядро и `viewer` настоящие; `cyborg.sessions` 1.4 и `remote-sessions` подставные (демон и ssh проверяет `remote-sessions`).

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PluginContext } from "@cyborg-harness/contracts";
import type { InlinePlugin } from "@cyborg-harness/testing";
import { rig } from "./kit.ts";

const ROOT = "/srv/clones/app";
const FILE = `${ROOT}/src/a.ts`;

function fakes(): {
  plugins: InlinePlugin[];
  calls: { op: string; path: string }[];
} {
  const calls: { op: string; path: string }[] = [];
  const sessions: InlinePlugin = {
    manifest: {
      id: "fake-sessions",
      version: "1.0.0",
      engines: { cyborg: "^1" },
      provides: { "cyborg.sessions": "1.4" },
    },
    module: {
      activate(ctx: PluginContext) {
        ctx.contracts.provide("cyborg.sessions", "1.4", {
          onChange: () => ({ dispose() {} }),
          reveal: async () => undefined,
          list: async () => [
            {
              id: "s1",
              title: "host",
              cwd: ROOT,
              remote: { resumeId: "r1", roots: [ROOT] },
            },
          ],
          active: async () => "s1",
          onActive: () => ({ dispose() {} }),
        } as never);
        return undefined;
      },
    },
  };
  const remote: InlinePlugin = {
    manifest: {
      id: "remote-sessions",
      version: "1.0.0",
      engines: { cyborg: "^1" },
      commands: {
        "remote-sessions.fs": {
          args: ["string", "string", "string"],
          callers: "plugins",
        },
      },
    },
    module: {
      activate(ctx: PluginContext) {
        ctx.commands.register("remote-sessions.fs", (resumeId, op, path) => {
          calls.push({ op: String(op), path: String(path) });
          assert.equal(resumeId, "r1");
          if (op === "read") return { content: "export const a = 2;\n" };
          if (op === "head") return "export const a = 1;\n";
          if (op === "root") return ROOT;
          return { error: "нет" };
        });
        return undefined;
      },
    },
  };
  return { plugins: [sessions, remote], calls };
}

describe("FR-17006: просмотр файлов клонов удалённой вкладки", () => {
  it("ST-17006: viewer.open-remote открывает вкладку без fs.read у вызывающего; read, head и root идут на хост, а не в шлюз", async () => {
    const f = fakes();
    await using t = await rig({ extra: f.plugins, noGit: true });
    const opened = (await t.blind
      .ctx()
      .commands.run("viewer.open-remote", {
        path: FILE,
        resumeId: "r1",
        line: 3,
      })) as { doc: string };
    assert.ok(opened.doc);
    const tabs = (await t.run("viewer.tabs")) as {
      path: string;
      line?: number;
    }[];
    assert.deepEqual(
      tabs.map((x) => [x.path, x.line]),
      [[FILE, 3]],
    );
    assert.deepEqual(await t.run("viewer.read", FILE), {
      content: "export const a = 2;\n",
    });
    assert.equal(await t.run("viewer.head", FILE), "export const a = 1;\n");
    assert.equal(await t.run("viewer.root", FILE), ROOT);
    assert.deepEqual(
      f.calls.map((c) => c.op),
      ["read", "head", "root"],
    );
  });

  it("ST-17006: чужая сессия и путь вне клонов не открываются; запись, запуск и картинка для файла клона закрыты", async () => {
    const f = fakes();
    await using t = await rig({ extra: f.plugins, noGit: true });
    const run = (c: string, ...a: unknown[]) =>
      t.blind.ctx().commands.run(c, ...a);
    await assert.rejects(
      run("viewer.open-remote", { path: FILE, resumeId: "other" }),
      /не лежит в клонах/,
    );
    await assert.rejects(
      run("viewer.open-remote", { path: "/etc/passwd", resumeId: "r1" }),
      /не лежит в клонах/,
    );
    assert.deepEqual(
      await t.run("viewer.write", { file: FILE, content: "x", base: "y" }),
      { error: "Файл на хосте удалённой сессии открыт только для чтения" },
    );
    assert.equal(await t.run("viewer.runnable", FILE), false);
    assert.deepEqual(await t.run("viewer.run", FILE), {
      error: "Запуск файла недоступен: файл на хосте удалённой сессии",
    });
    await assert.rejects(
      t.run("viewer.image", FILE, "i1"),
      /только для чтения/,
    );
    assert.deepEqual(
      f.calls,
      [],
      "на хост ходили только за чтением, ни одной записи",
    );
  });
});
