import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { vendorPurify } from '../lib/monaco-purify.ts';
import { REPO_ROOT } from '../lib/util.ts';

const temp = mkdtempSync(path.join(tmpdir(), 'monaco-purify-'));
after(() => rmSync(temp, { recursive: true, force: true }));

const COPY = 'node_modules/monaco-editor/esm/vs/base/browser/dompurify/dompurify.js';
const version = (file: string): string => /@license DOMPurify (\d+\.\d+\.\d+)/.exec(readFileSync(file, 'utf8'))?.[1] ?? '';

describe('копия DOMPurify внутри monaco-editor', () => {
  it('перед сборкой заменяется пакетом dompurify репозитория', () => {
    vendorPurify(REPO_ROOT);
    const installed = JSON.parse(readFileSync(path.join(REPO_ROOT, 'node_modules/dompurify/package.json'), 'utf8')) as { version: string };
    assert.equal(version(path.join(REPO_ROOT, COPY)), installed.version);
  });

  it('без monaco-editor делать нечего, без копии внутри него - отказ', () => {
    vendorPurify(temp);
    mkdirSync(path.join(temp, 'node_modules/monaco-editor'), { recursive: true });
    writeFileSync(path.join(temp, 'node_modules/monaco-editor/package.json'), '{}');
    assert.throws(() => vendorPurify(temp), /нет копии DOMPurify/);
  });
});
