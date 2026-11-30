// FR-17006 (M-05d): дерево клонов удалённой вкладки. Ядро, `files`, `projects`, `git` настоящие; поставщик сессий 1.4 и `remote-sessions` подставные (настоящий демон проверяет
// `remote-sessions`: его тесты на настоящем демоне и подставном ssh). Здесь проверено то, что делает `files`: какая область, какие корни, чьё чтение, что с отметками и веткой.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fakeRemote, fakeSessions, repo, rig, until } from "./kit.ts";

const ROOT = "/srv/clones/app";
const tab = (id = "s-remote", roots: string[] = [ROOT]) => ({
  id,
  title: "Хост · app",
  cwd: ROOT,
  remote: { resumeId: "r1", roots },
});

describe("FR-17006: дерево клонов удалённой вкладки", () => {
  it("ST-17006: активная удалённая вкладка - область «remote:», корни - клоны хоста, дерево читает хост (list), а не шлюз", async () => {
    const sessions = fakeSessions("1.4");
    const far = fakeRemote();
    far.dirs.set(ROOT, [
      { name: "src", isDir: true },
      { name: "a.txt", isDir: false },
    ]);
    far.dirs.set(`${ROOT}/src`, [{ name: "b.ts", isDir: false }]);
    far.status.set(ROOT, { "a.txt": "M", "src/b.ts": "?" });
    far.branch.set(ROOT, "feature/x");
    sessions.tabs = [tab()];
    sessions.setActive("s-remote");
    await using t = await rig({ sessions, extra: [far.plugin] });
    const view = await t.view();
    assert.equal(view.scope, "remote:s-remote");
    assert.equal(view.auto, "remote:s-remote");
    assert.deepEqual(
      view.scopes.map((s) => s.id),
      ["project", "remote:s-remote"],
    );
    const root = await until("корень клона показан", async () =>
      (await t.view()).roots.find(
        (r) =>
          r.path === ROOT && r.nodes[ROOT] !== undefined && r.branch !== null,
      ),
    );
    assert.equal(root.branch, "feature/x");
    assert.equal(root.switchable, false);
    assert.deepEqual(
      root.nodes[ROOT]?.map((e) => e[0]),
      ["src", "a.txt"],
    );
    const marked = await until("отметки с хоста", async () =>
      (await t.view()).roots[0]?.nodes[ROOT]?.find(
        (e) => e[0] === "a.txt" && e[2] !== null,
      ),
    );
    assert.equal(marked[2], "modified");
    assert.equal(
      (await t.view()).roots[0]?.nodes[ROOT]?.find((e) => e[0] === "src")?.[2],
      "changed",
    );
    await t.run("files.expand", `${ROOT}/src`);
    assert.ok(
      far.calls.some(
        (c) =>
          c.op === "list" && c.path === `${ROOT}/src` && c.resumeId === "r1",
      ),
    );
  });

  it("ST-17006: активна локальная вкладка или активной нет - область по прежнему правилу; удалённая вкладка при этом остаётся в списке областей и не ходит в хост, пока её не открыли", async () => {
    using r = repo({ files: { "x.txt": "x\n" } });
    const sessions = fakeSessions("1.4");
    const far = fakeRemote();
    sessions.tabs = [tab()];
    await using t = await rig({ sessions, extra: [far.plugin] });
    await t.setProject([r.dir]);
    const view = await t.view();
    assert.equal(view.auto, "project");
    assert.deepEqual(
      view.scopes.map((s) => s.id),
      ["project", "remote:s-remote"],
    );
    assert.equal(far.calls.length, 0);
  });

  it("ST-17006: смена активной вкладки (onActive) просит вид перечитать; сессия без remote.roots - подсказка, а не ошибка", async () => {
    const sessions = fakeSessions("1.4");
    const far = fakeRemote();
    sessions.tabs = [tab("s-remote", [])];
    await using t = await rig({ sessions, extra: [far.plugin] });
    await t.view();
    const before = t.sent.length;
    sessions.setActive("s-remote");
    await until("вид позван", () => t.sent.length > before);
    const view = await t.view();
    assert.equal(view.scope, "remote:s-remote");
    assert.equal(view.roots.length, 0);
    assert.match(view.hint ?? "", /ещё не готовы/);
  });

  it("ST-17006: файл клона открывается в просмотре с resumeId; смена ветки клона отказана (только чтение)", async () => {
    const sessions = fakeSessions("1.4");
    const far = fakeRemote();
    far.dirs.set(ROOT, [{ name: "a.txt", isDir: false }]);
    sessions.tabs = [tab()];
    sessions.setActive("s-remote");
    await using t = await rig({ sessions, extra: [far.plugin] });
    await until(
      "корень показан",
      async () => (await t.view()).roots.length > 0,
    );
    await t.run("files.open", `${ROOT}/a.txt`);
    assert.deepEqual(
      t.viewer.requests,
      [{ path: `${ROOT}/a.txt`, resumeId: "r1" }],
      "просмотру названа и сессия на хосте",
    );
    await assert.rejects(
      t.run("files.switch", ROOT, "main"),
      /только для чтения/,
    );
    await assert.rejects(t.run("files.branches", ROOT), /только для чтения/);
  });
});
