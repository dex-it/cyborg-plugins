// Часть allowed-paths.test.ts ai-cyborg «обработчики каналов fs:* и git:*». Семь каналов одного диспетчера разошлись по плагинам: list -> `files.list`,
// files -> `cyborg.git.files`, read -> `viewer.read`, root, branch, status, headContent -> члены `cyborg.git`. Отказ вне репозиториев даёт шлюз ядра
// по праву `workspace`, и проверяется он здесь на всех семи сразу; обёртка git в PATH показывает, что до git дело не доходит.

import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { repo, rig, PLUGIN_DIR, type Rig } from './kit.ts';

const PLUGINS = path.resolve(PLUGIN_DIR, '..', '..');
const open = (repoDir: string) => rig({ repos: [repoDir], extra: [path.join(PLUGINS, 'code', 'files'), path.join(PLUGINS, 'code', 'viewer')] });

/** Семь прежних каналов; `viewer.read` отдаёт отказ полем `error`, здесь он превращается в исключение. */
function channels(t: Rig) {
  const git = t.git as unknown as Record<'files' | 'root' | 'branch' | 'status' | 'headContent', (arg: unknown) => Promise<unknown>>;
  return {
    list: (arg: unknown) => t.kernel.run('files.list', arg),
    files: (arg: unknown) => git.files(arg),
    read: async (arg: unknown) => {
      const reply = (await t.kernel.run('viewer.read', arg)) as { error?: string };
      if (reply.error !== undefined) throw new Error(reply.error);
      return reply;
    },
    root: (arg: unknown) => git.root(arg),
    branch: (arg: unknown) => git.branch(arg),
    status: (arg: unknown) => git.status(arg),
    headContent: (arg: unknown) => git.headContent(arg),
  };
}

/** Строка вне корней - отказ шлюза по правам; не строка до шлюза не доходит: её отклоняет схема команды или шлюз вызова. */
const refused = (outside: unknown) => (error: unknown): boolean => {
  const { code, message } = error as { code?: string; message: string };
  if (typeof outside === 'string') return code === 'PermissionDenied' || /PermissionDenied|вне разрешённых|вне области|нет доступа/i.test(message);
  return code === 'Invalid' || /string|строк/i.test(message);
};

describe('прежние каналы fs:* и git:* на границе workspace', () => {
  it('каждый канал отказывает вне репозиториев, не доходя до файловой системы и git', async () => {
    using r = repo();
    await using t = await open(r.dir);
    const c = channels(t);
    t.mark();
    for (const outside of ['/etc', '/etc/hosts', path.dirname(r.dir), `${r.dir}-evil`, undefined, 42]) {
      await assert.rejects(c.list(outside), refused(outside), `list ${String(outside)}`);
      await assert.rejects(c.files(outside), refused(outside), `files ${String(outside)}`);
      await assert.rejects(c.read(outside), refused(outside), `read ${String(outside)}`);
      await assert.rejects(c.root(outside), refused(outside), `root ${String(outside)}`);
      await assert.rejects(c.branch(outside), refused(outside), `branch ${String(outside)}`);
      await assert.rejects(c.status(outside), refused(outside), `status ${String(outside)}`);
      await assert.rejects(c.headContent(outside), refused(outside), `headContent ${String(outside)}`);
    }
    assert.deepEqual(t.since(), [], 'git не запускали');
  });

  it('в репозитории проекта все семь каналов отвечают', async () => {
    using r = repo({ files: { 'a.ts': 'const a = 1;\n' } });
    await using t = await open(r.dir);
    const c = channels(t);
    const file = path.join(r.dir, 'a.ts');
    const answers = {
      list: ((await c.list(r.dir)) as { name: string }[]).map((e) => e.name),
      files: await c.files(r.dir),
      read: ((await c.read(file)) as { content?: string }).content,
      root: await c.root(r.dir),
      branch: await c.branch(r.dir),
      status: ((await c.status(r.dir)) as { branch: string }).branch,
      headContent: await c.headContent(file),
    };
    assert.deepEqual(answers, { list: ['a.ts'], files: ['a.ts'], read: 'const a = 1;\n', root: r.dir, branch: 'main', status: 'main', headContent: 'const a = 1;\n' });
  });
});
