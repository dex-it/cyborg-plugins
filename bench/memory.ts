// Память процессов приложения по мерам scripts/bench.mjs ai-cyborg: macOS - footprint, Linux - Pss.
// Хосты плагинов и pty - utilityProcess с узлом (`node.mojom.NodeService`): их считают отдельно от главного и рендереров.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export interface Proc {
  readonly pid: number;
  readonly ppid: number;
  readonly command: string;
}

export interface AppProcesses {
  readonly main: number;
  readonly renderers: readonly number[];
  readonly hosts: readonly number[];
  readonly others: readonly number[];
}

export function parseProcessTable(text: string): Proc[] {
  return text.split('\n').flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] ?? '' }] : [];
  });
}

/** Главный процесс - без `--type=` с нашим каталогом данных; остальные - все его потомки (на Linux рендереры идут через zygote). */
export function classify(table: readonly Proc[], userData: string): AppProcesses {
  const main = table.find((p) => p.command.includes(`--user-data-dir=${userData}`) && !p.command.includes('--type='));
  if (!main) throw new Error('не нашли главный процесс приложения');
  const found: Proc[] = [];
  for (let parents = new Set([main.pid]); parents.size > 0; ) {
    const children = table.filter((p) => parents.has(p.ppid));
    found.push(...children);
    parents = new Set(children.map((p) => p.pid));
  }
  const renderers = found.filter((p) => p.command.includes('--type=renderer'));
  const hosts = found.filter((p) => p.command.includes('node.mojom.NodeService'));
  // Прочие - только процессы Chromium: программы в pty (claude, оболочка) памятью приложения не являются.
  const others = found.filter((p) => p.command.includes('--type=') && !renderers.includes(p) && !hosts.includes(p));
  return { main: main.pid, renderers: renderers.map((p) => p.pid), hosts: hosts.map((p) => p.pid), others: others.map((p) => p.pid) };
}

function bytes(pid: number): number {
  if (process.platform === 'darwin') {
    const m = /Footprint:\s*(\d+)\s*B/.exec(execFileSync('footprint', ['-p', String(pid), '--format', 'bytes'], { encoding: 'utf8' }));
    if (!m) throw new Error(`footprint не дал число для ${pid}`);
    return Number(m[1]);
  }
  const m = /^Pss:\s+(\d+) kB/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'));
  if (!m) throw new Error(`нет Pss для ${pid}`);
  return Number(m[1]) * 1024;
}

export function appMemory(userData: string): Record<'main' | 'renderer' | 'hosts' | 'total', number> {
  const table = parseProcessTable(execFileSync('ps', ['-axww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
  const found = classify(table, userData);
  const sum = (pids: readonly number[]): number => pids.reduce((total, pid) => total + bytes(pid), 0) / 2 ** 20;
  const main = sum([found.main]);
  const renderer = sum(found.renderers);
  const hosts = sum(found.hosts);
  return { main, renderer, hosts, total: main + renderer + hosts + sum(found.others) };
}
