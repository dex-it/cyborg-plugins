// FR-17006 (M-05d): поиск по клонам удалённой вкладки. Ядро и `search` настоящие; `cyborg.sessions` 1.4 и `remote-sessions` подставные
// (совпадения считает демон на хосте, его проверяет `remote-sessions` на настоящем демоне и подставном ssh). Здесь: чьи корни в окне, куда уходит запрос, как открывается выбранный файл.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PluginContext } from "@cyborg-harness/contracts";
import type { InlinePlugin } from "@cyborg-harness/testing";
import type { LinesReply } from "../protocol.ts";
import { openSearch, repo, rig } from "./kit.ts";

const ROOT = "/srv/clones/app";
const plain = { regex: false, caseSensitive: false, wholeWord: false };

function fakes(active: string | null): {
  plugins: InlinePlugin[];
  calls: { name: string; args: unknown[] }[];
} {
  const calls: { name: string; args: unknown[] }[] = [];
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
          active: async () => active,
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
        "remote-sessions.search": {
          args: ["string", "string", "record"],
          callers: "plugins",
        },
      },
    },
    module: {
      activate(ctx: PluginContext) {
        ctx.commands.register("remote-sessions.fs", (...args) => {
          calls.push({ name: "fs", args });
          return ["a.ts", "src/b.ts"];
        });
        ctx.commands.register("remote-sessions.search", (...args) => {
          calls.push({ name: "search", args });
          return {
            hits: [
              {
                rel: "src/b.ts",
                line: 4,
                text: "  const needle = 1;",
                range: { start: 8, end: 14 },
                ...(args[1] === "changes" && { sign: "+" }),
              },
            ],
            truncated: false,
          };
        });
        return undefined;
      },
    },
  };
  return { plugins: [sessions, remote], calls };
}

describe("FR-17006: поиск по клонам удалённой вкладки", () => {
  it("ST-17006: активная удалённая вкладка - корни окна её клоны; список файлов, текст и изменения идут на хост; выбранный файл открывает viewer.open-remote", async () => {
    const f = fakes("s1");
    await using t = await rig({ extra: f.plugins });
    const o = await openSearch(t, "text");
    assert.deepEqual(o.data.roots, [{ path: ROOT, label: "app" }]);
    const run = (c: string, ...a: unknown[]) =>
      t.kernel.runOwn("search", c, o.data.ticket, ...a);
    const text = (await run("search.text", {
      root: ROOT,
      query: "needle",
      options: plain,
    })) as LinesReply;
    assert.deepEqual(
      text.hits.map((h) => [h.rel, h.line, h.text, h.range]),
      [["src/b.ts", 4, "const needle = 1;", { start: 6, end: 12 }]],
      "строка обрезана слева, подсветка сдвинута",
    );
    const changes = (await run("search.changes", {
      root: ROOT,
      query: "needle",
      options: plain,
    })) as LinesReply;
    assert.equal(changes.hits[0]?.sign, "+");
    assert.deepEqual(await run("search.load"), { count: 2, truncated: false });
    assert.deepEqual(
      f.calls.map((c) => [c.name, c.args[0], c.args[1]]),
      [
        ["search", "r1", "text"],
        ["search", "r1", "changes"],
        ["fs", "r1", "files"],
      ],
    );
    await o.ctx.modal?.close({ path: `${ROOT}/src/b.ts`, line: 4 });
    await o.done;
    assert.deepEqual(t.viewer.opened, [
      { path: `${ROOT}/src/b.ts`, resumeId: "r1", line: 4 },
    ]);
  });

  it("ST-17006: активна локальная вкладка или активной нет - корни проекта, на хост запросов нет", async () => {
    using r = repo({ files: { "a.txt": "needle\n" } });
    const f = fakes(null);
    await using t = await rig({ repos: [r.dir], extra: f.plugins });
    const o = await openSearch(t, "text");
    assert.ok(
      o.data.roots.some((x) => x.path === r.dir) &&
        !o.data.roots.some((x) => x.path === ROOT),
      "корни проекта, клонов хоста нет",
    );
    const reply = (await t.kernel.runOwn(
      "search",
      "search.text",
      o.data.ticket,
      { root: r.dir, query: "needle", options: plain },
    )) as LinesReply;
    assert.deepEqual(
      reply.hits.map((h) => h.rel),
      ["a.txt"],
    );
    assert.deepEqual(f.calls, []);
  });
});
