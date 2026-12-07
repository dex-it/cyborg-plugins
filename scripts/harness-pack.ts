// npm run harness:pack -- [каталог клона cyborg-harness] [--out <каталог>] [--rehearse]
// Подготовка к отказу от `harness:link` (T-01): `npm pack` пакетов собранного клона ядра, их метаданные и, с --rehearse,
// проверки репозитория на копии, где пакеты поставлены из этих tarball, а не ссылками. В реестр ничего не публикуется,
// клон ядра не меняется (`--ignore-scripts`: берётся то, что в нём уже собрано).

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { HARNESS_PACKAGES, publicationNotes, withTarballs, type PackageMeta } from './lib/harness-packages.ts';
import { REPO_ROOT } from './lib/util.ts';

const { values, positionals } = parseArgs({ options: { out: { type: 'string' }, rehearse: { type: 'boolean' } }, allowPositionals: true });
const harness = path.resolve(REPO_ROOT, positionals[0] ?? process.env.CYBORG_HARNESS_DIR ?? path.join('..', 'cyborg-harness'));
const out = path.resolve(REPO_ROOT, values.out ?? path.join('dist', 'harness-pack'));

mkdirSync(out, { recursive: true });
const manifests: PackageMeta[] = [];
const tarballs: Record<string, string> = {};
for (const { name, dir } of HARNESS_PACKAGES) {
  const source = path.join(harness, dir);
  if (!existsSync(path.join(source, 'dist'))) {
    console.error(`harness:pack: ${source} не собран: в клоне выполните npm ci && npm run build:packages`);
    process.exit(1);
  }
  const manifest = JSON.parse(readFileSync(path.join(source, 'package.json'), 'utf8')) as PackageMeta;
  manifests.push(manifest);
  const [packed] = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', out], { cwd: source, encoding: 'utf8' })) as [{ filename: string; entryCount: number }];
  tarballs[name] = path.join(out, packed.filename);
  console.log(`harness:pack: ${name}@${manifest.version}: ${packed.filename}, файлов ${packed.entryCount}`);
}
for (const note of publicationNotes(manifests)) console.log(`harness:pack: перед выпуском: ${note}`);

if (values.rehearse) {
  const copy = mkdtempSync(path.join(tmpdir(), 'cyborg-harness-pack-'));
  try {
    // Копия того, что лежит в git (и новых неигнорируемых файлов): без node_modules и ссылок на клон ядра.
    const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: REPO_ROOT, encoding: 'utf8' }).split('\0');
    for (const file of files) if (file && existsSync(path.join(REPO_ROOT, file))) cpSync(path.join(REPO_ROOT, file), path.join(copy, file), { recursive: true });
    const manifest = JSON.parse(readFileSync(path.join(copy, 'package.json'), 'utf8')) as Record<string, unknown>;
    writeFileSync(path.join(copy, 'package.json'), `${JSON.stringify(withTarballs(manifest, tarballs), null, 2)}\n`);
    const env = { ...process.env };
    delete env.CYBORG_HARNESS_DIR;
    delete env.CYBORG_PLUGIN;
    const npm = (...args: string[]): void => {
      console.log(`harness:pack: репетиция: npm ${args.join(' ')}`);
      execFileSync('npm', args, { cwd: copy, env, stdio: 'inherit' });
    };
    // Без скриптов установки: peer-зависимости адаптера (electron, node-pty) проверкам репозитория не нужны.
    npm('install', '--ignore-scripts', '--no-audit', '--no-fund');
    for (const script of ['check', 'check:plugins', 'typecheck', 'test']) npm('run', script);
    npm('run', 'bundle', '--', '--all');
    console.log('harness:pack: репетиция пройдена: проверки репозитория идут на пакетах из tarball');
  } finally {
    rmSync(copy, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
