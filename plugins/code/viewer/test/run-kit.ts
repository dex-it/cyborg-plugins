// Подставной `RunHost` на настоящей файловой системе для тестов запуска без ядра: путь, бит исполнения, начало файла и хэш - настоящие, окно и терминал - записи.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { RunHost } from '../run-file.ts';
import type { RunApprovals } from '../run-approvals.ts';
import type { ApprovalFile } from '../run-approvals.ts';
import { TEMP_SCRIPT, TEMP_TAG } from '../run-host.ts';
import type { CommandWarning, EnvOverlay, RunWarning } from '../run-text.ts';
import { cleanPath } from '../text.ts';

export const isRoot = process.getuid?.() === 0;

export interface NodeHostOptions {
  /** Каталог временных файлов запуска; нужен тестам с окружением. */
  readonly tempDir?: string;
  /** Каталоги, внутри которых файл разрешён (как `workspace`). */
  readonly roots: readonly string[];
  readonly platform?: string;
  readonly shell?: string | undefined;
  readonly terminal?: { name: string; target?: string } | null;
}

export interface NodeHost extends RunHost {
  readonly confirms: RunWarning[];
  /** Вопросы о запуске по просьбе плагина; отвечает тот же `answer`. */
  readonly commands: CommandWarning[];
  readonly launches: { program: string; args: readonly string[]; cwd: string }[];
  /** Что ответить на вопрос; функция может изменить файл «пока человек решает». */
  answer: boolean | (() => boolean | Promise<boolean>);
  launchResult: { error?: string };
  terminal: { name: string; target?: string } | null;
  /** Управляемое окружение и `TERMINAL`; что запрошено у поиска эмулятора. */
  managed: EnvOverlay;
  ownTerminalVar: string | undefined;
  readonly asked: (string | undefined)[];
  readonly temps: string[];
}

export function nodeHost(options: NodeHostOptions): NodeHost {
  const inside = (real: string): boolean => options.roots.some((root) => real === root || real.startsWith(`${root}/`));
  const host: NodeHost = {
    platform: options.platform ?? 'linux',
    confirms: [],
    commands: [],
    launches: [],
    answer: true,
    launchResult: {},
    terminal: options.terminal === undefined ? { name: 'xterm' } : options.terminal,
    managed: { set: {}, unset: [] },
    ownTerminalVar: undefined,
    asked: [],
    temps: [],
    async overlay() {
      return host.managed;
    },
    async terminalVar() {
      return host.ownTerminalVar;
    },
    // Тот же скрипт, что в плагине: права и ввод проверяются на настоящем sh.
    async writeTemp(name, text) {
      if (options.tempDir === undefined) throw new Error('тесту не задан каталог временных файлов');
      const r = spawnSync('sh', ['-c', TEMP_SCRIPT, TEMP_TAG, options.tempDir, name], { input: text, encoding: 'utf8' });
      const file = r.stdout.trim();
      if (r.status !== 0) throw new Error(r.stderr);
      host.temps.push(file);
      return { file, remove: async () => fs.rmSync(path.dirname(file), { recursive: true, force: true }) };
    },
    async shell() {
      return 'shell' in options ? options.shell : '/bin/bash';
    },
    async realpath(file) {
      const clean = cleanPath(file, 'viewer.run');
      const real = fs.realpathSync(clean);
      if (!inside(real)) throw new Error('Путь вне репозиториев');
      return real;
    },
    async stat(real) {
      const s = fs.statSync(real);
      return { kind: s.isFile() ? 'file' : s.isDirectory() ? 'dir' : 'other', size: s.size };
    },
    async head(real, max) {
      const fd = fs.openSync(real, 'r');
      try {
        const buf = Buffer.alloc(Math.max(4, max));
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        // Как `readSlice` ядра: незаконченный символ на конце куска не входит в `bytes`.
        let end = n;
        while (end > 0 && n === buf.length && ((buf[end - 1] ?? 0) & 0xc0) === 0x80) end--;
        if (end > 0 && n === buf.length && (buf[end - 1] ?? 0) >= 0xc0) end--;
        return { text: new TextDecoder('utf-8').decode(buf.subarray(0, end)), bytes: end };
      } finally {
        fs.closeSync(fd);
      }
    },
    async executable(real) {
      try {
        fs.accessSync(real, fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    },
    async hash(real) {
      try {
        return createHash('sha256').update(fs.readFileSync(real)).digest('hex');
      } catch (error) {
        throw new Error((error as NodeJS.ErrnoException).code ?? String(error));
      }
    },
    async findTerminal(own) {
      host.asked.push(own);
      return host.terminal;
    },
    async launch(program, args, cwd) {
      host.launches.push({ program, args, cwd });
      return host.launchResult;
    },
    async confirmCommand(warning) {
      host.commands.push(warning);
      return typeof host.answer === 'function' ? host.answer() : host.answer;
    },
    async confirm(warning) {
      host.confirms.push(warning);
      return typeof host.answer === 'function' ? host.answer() : host.answer;
    },
  };
  return host;
}

/** Файл одобрений на настоящем файле. */
export function fileStore(file: string, onWrite?: () => void): ApprovalFile {
  return {
    read: async () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined),
    write: async (text) => {
      onWrite?.();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    },
  };
}

export type { RunApprovals };
