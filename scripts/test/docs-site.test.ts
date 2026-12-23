// FR-6003: сайт публикуется на GitHub Pages из master (пуш и ручной запуск), PR его только собирает и проверяет.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { REPO_ROOT } from '../lib/util.ts';

const workflow = readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'docs-site.yml'), 'utf8');

/** Текст job: от его ключа до следующего ключа того же уровня. */
const job = (name: string): string => new RegExp(`\\n  ${name}:\\n((?:(?:    .*)?\\n)+)`).exec(workflow)?.[1] ?? '';

describe('публикация сайта документации (FR-6003)', () => {
  it('запускается на пуш в master, вручную и на PR', () => {
    assert.match(workflow, /\n {2}push:\n {4}branches:\n {6}- master\n/);
    assert.match(workflow, /\n {2}workflow_dispatch:/);
    assert.match(workflow, /\n {2}pull_request:\n {4}paths:\n/);
  });

  it('сборка проверяет ссылки, деплой идёт только из master и не из PR', () => {
    assert.match(job('build'), /run: npm run verify/);
    assert.doesNotMatch(job('build'), /pages: write/);
    const deploy = job('deploy');
    assert.match(deploy, /if: github\.event_name != 'pull_request' && !github\.event\.repository\.private && github\.ref == 'refs\/heads\/master'/);
    assert.match(deploy, /uses: actions\/deploy-pages@[0-9a-f]{40}/);
  });
});
