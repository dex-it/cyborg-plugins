// Локальные картинки Markdown (FR-16002): главная часть читает файл `fs.readDataUrl` в области `workspace` и отдаёт виду кусками (сообщение до 64 КиБ), вид склеивает.
// Ядро и `viewer` настоящие; файлы лежат в настоящем репозитории и вне его.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { IMAGE_LIMIT } from '../image.ts';
import { until as untilDom } from './dom.ts';
import { mounted, repo, rig, type Mounted } from './kit.ts';

const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** Файл с подписью PNG и заполнением: ядро узнаёт тип по первым байтам. */
const png = (size: number): Buffer => Buffer.concat([Buffer.from(PNG_HEAD), Buffer.alloc(Math.max(0, size - PNG_HEAD.length), 7)]);
const urlOf = (bytes: Buffer): string => `data:image/png;base64,${bytes.toString('base64')}`;
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1"/></svg>';

interface Chunk {
  type: 'image';
  id: string;
  index: number;
  count: number;
  part: string;
}
const chunksOf = (sent: unknown[]): Chunk[] => sent.filter((m): m is Chunk => (m as { type?: string }).type === 'image');

async function openDoc(m: Mounted, file: string): Promise<void> {
  const before = m.md.rendered.length;
  await m.open(file);
  await untilDom(() => m.md.rendered.length > before, 'документ показан');
}
const imageOf = (m: Mounted) => m.md.rendered.at(-1)!.options.image!;

describe('локальные картинки Markdown (FR-16002)', () => {
  it('картинка внутри workspace: вид получает data-адрес с типом по содержимому; небольшая - одним куском', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const bytes = png(3000);
    r.write('docs/img/a.png', bytes);
    r.write('docs/img/v.svg', SVG);
    await mounted(t, async (m) => {
      await openDoc(m, r.write('docs/a.md', '![a](img/a.png)'));
      const image = imageOf(m);
      assert.equal(await image(`${r.dir}/docs/img/a.png`), urlOf(bytes));
      assert.equal(chunksOf(t.sent).length, 1);
      assert.equal(await image(`${r.dir}/docs/img/v.svg`), `data:image/svg+xml;base64,${Buffer.from(SVG).toString('base64')}`);
    });
    t.clean();
  });

  it('большая картинка уходит кусками не больше 64 КиБ и склеивается без потерь; куски разных картинок не смешиваются', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const big = png(300_000);
    const other = png(150_000);
    r.write('big.png', big);
    r.write('other.png', other);
    await mounted(t, async (m) => {
      await openDoc(m, r.write('a.md', 'x'));
      const image = imageOf(m);
      const [one, two] = await Promise.all([image(`${r.dir}/big.png`), image(`${r.dir}/other.png`)]);
      assert.equal(one, urlOf(big));
      assert.equal(two, urlOf(other));
      const chunks = chunksOf(t.sent);
      assert.ok(chunks.length >= 8, `кусков ${String(chunks.length)}`);
      for (const c of chunks) assert.ok(JSON.stringify(c).length < 64 * 1024, `кусок ${String(c.index)} из ${c.id}`);
      assert.equal(new Set(chunks.map((c) => c.id)).size, 2);
    });
    t.clean();
  });

  it('вне области (чужой каталог, ссылка наружу), без файла, не картинка и выше предела - отказ, вид показывает рамку; журнал знает об отказе в области', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const outside = mkdtempSync(path.join(tmpdir(), 'viewer-out-'));
    try {
      writeFileSync(path.join(outside, 'secret.png'), png(100));
      r.write('notimg.png', 'это не картинка\n');
      r.write('huge.png', png(IMAGE_LIMIT + 1));
      r.write('edge.png', png(IMAGE_LIMIT));
      await mounted(t, async (m) => {
        await openDoc(m, r.write('a.md', 'x'));
        const image = imageOf(m);
        await assert.rejects(image(path.join(outside, 'secret.png')));
        await assert.rejects(image(`${r.dir}/net.png`));
        await assert.rejects(image(`${r.dir}/notimg.png`));
        await assert.rejects(image(`${r.dir}/huge.png`), /2|больше|предел|large|limit/i);
        const edge = await image(`${r.dir}/edge.png`);
        assert.equal(edge.length, urlOf(png(IMAGE_LIMIT)).length, 'ровно предел проходит');
        await assert.rejects(image('относительный.png'));
      });
      assert.ok(t.kernel.journal.some((e) => e.pluginId === 'viewer' && e.kind === 'denied'), 'отказ вне области записан');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('команда принимает только абсолютный путь без . и .. и строку-идентификатор', async () => {
    await using t = await rig();
    await assert.rejects(t.kernel.runOwn('viewer', 'viewer.image', '/a/../b.png', 'x'));
    await assert.rejects(t.kernel.runOwn('viewer', 'viewer.image', '/a/b.png', ''));
  });
});
