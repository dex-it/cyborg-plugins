// monaco-editor держит свою копию DOMPurify и пакет dompurify не импортирует, поэтому одного overrides в package.json мало: в бандле вида
// viewer осталась бы 3.4.17 (GHSA-qm7q-q8h9-jg8q, GHSA-hrxw-jjj6-2g2j). Перед сборкой копия заменяется той версией, что проверяет npm audit;
// то же решение у стенда ядра (cyborg-harness, playground/scripts/build.mjs). Убрать вместе с overrides, когда monaco поднимет свою выше 3.4.18.

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function vendorPurify(root: string): void {
  const modules = path.join(root, 'node_modules');
  if (!existsSync(path.join(modules, 'monaco-editor'))) return;
  const copy = path.join(modules, 'monaco-editor', 'esm', 'vs', 'base', 'browser', 'dompurify', 'dompurify.js');
  if (!existsSync(copy)) throw new Error(`нет копии DOMPurify в monaco-editor: ${copy}`);
  const source = readFileSync(path.join(modules, 'dompurify', 'dist', 'purify.es.mjs'));
  if (readFileSync(copy).equals(source)) return;
  // Бандлы собираются и параллельно (тесты): подмена переименованием, чтобы соседняя сборка не прочитала половину файла.
  const temp = `${copy}.${process.pid}.tmp`;
  writeFileSync(temp, source);
  renameSync(temp, copy);
}
