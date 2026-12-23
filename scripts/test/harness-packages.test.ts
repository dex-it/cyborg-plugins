import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HARNESS_PACKAGES, publicationNotes, withTarballs } from '../lib/harness-packages.ts';

describe('пакеты ядра', () => {
  it('замена ссылок на tarball: прямые зависимости и overrides на каждый пакет, прочее не тронуто', () => {
    const manifest = withTarballs({ name: 'x', devDependencies: { esbuild: '^1' } }, { 'cyborg-plugin': '/t/cp.tgz' });
    assert.deepEqual(manifest, { name: 'x', devDependencies: { esbuild: '^1', 'cyborg-plugin': 'file:/t/cp.tgz' }, overrides: { 'cyborg-plugin': '$cyborg-plugin' } });
  });

  it('называет, что мешает выпуску: закрытый пакет, доступ по токену, лицензия', () => {
    const notes = publicationNotes([
      { name: 'a', version: '1', private: true, license: 'MIT' },
      { name: 'b', version: '1', license: 'UNLICENSED', publishConfig: { access: 'restricted' } },
    ]);
    assert.deepEqual(notes.map((n) => n.split(':')[0]), ['a', 'b', 'b']);
  });

  it('список один на harness:link и harness:pack и называет все пять пакетов', () => {
    assert.deepEqual(HARNESS_PACKAGES.map((p) => p.name).sort(), ['@cyborg-harness/contracts', '@cyborg-harness/core', '@cyborg-harness/electron', '@cyborg-harness/testing', 'cyborg-plugin']);
  });
});
