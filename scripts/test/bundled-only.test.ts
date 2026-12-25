// Члены контрактов только для плагинов поставки (`provides.<контракт>.bundledOnly`): перечень закреплён здесь и сверяется со всеми манифестами репозитория,
// а на настоящем ядре проверяется, что стороннему плагину вызов отклоняется, а плагину поставки доходит. Поставщик и потребители - из кода теста,
// `provides` взят из манифеста поставщика. Нужен `npm run harness:link`; без него проверка на ядре пропускается.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

// Имя в переменной: типы тест-кита не нужны, чтобы `npm run typecheck` проходил и без ссылок на ядро.
const SPEC = '@cyborg-harness/testing';
type Kit = { startKernel: (options: Record<string, unknown>) => Promise<Kernel> };
interface Kernel extends AsyncDisposable {
  journal: { kind: string; pluginId?: string; method?: string; reason?: string }[];
  run(command: string, ...args: unknown[]): Promise<unknown>;
  waitForJournal(match: { kind: string; pluginId?: string }): Promise<unknown>;
}

const kit = await import(SPEC).then((m: Kit) => m).catch(() => undefined);
const skip = kit === undefined && 'нет @cyborg-harness/testing: npm run harness:link';

/** Что в каком контракте закрыто от сторонних плагинов: действия в сессии агента, запуск без вопроса, запись в репозиторий и значения окружения. */
const CLOSED: Readonly<Record<string, readonly string[]>> = {
  'cyborg.sessions': ['adoptRemote', 'create', 'paste', 'send', 'setBuiltin', 'setLabels'],
  'cyborg.session-bar': ['draft', 'press', 'shown'],
  'cyborg.tree-actions': ['reasons', 'run'],
  'cyborg.agent-tool': ['call'],
  'cyborg.projects': ['writeProjectFile'],
  'cyborg.env': ['snapshot', 'stale', 'stamp'],
  // В тексте команды перед запуском агента бывает секрет.
  'cyborg.prelaunch': ['command', 'ready'],
  // Всё, кроме `facts`: файлы и следы сессий агента и история из каталога настроек, которых у вызывающего в правах нет.
  'cyborg.agent': ['acceptsInput', 'deleteHistory', 'ended', 'history', 'historyFacts', 'launch', 'namedHistory', 'onInput', 'setBuiltin', 'watch'],
  'cyborg.project-settings': ['save'],
  // Уведомление от имени приложения с переходом в сессию.
  'session-notifications.outcome': ['dismiss', 'show'],
  // Действия на SSH-хостах и чтение с них.
  'cyborg.remote-sessions': ['close', 'createTask', 'fs', 'hosts', 'links', 'outcome', 'prepare', 'report', 'search', 'sleep'],
  // Запуск без своего вопроса поставщика: согласие берёт сам вызывающий из поставки.
  'cyborg.terminal': ['runFileTrusted', 'runTrusted'],
};

/** Сверх общего для контракта: член есть только у этого поставщика. Пометку на отсутствующий член ядро пишет в журнал как пустую, поэтому остальным она не нужна. */
const OWN: Readonly<Record<string, readonly string[]>> = { 'remote-sessions cyborg.agent': ['historyUnreachable'] };

/** Поставщики вне перечня: `agent-shell` не хранит ни файлов, ни истории. */
const OUTSIDE: ReadonlySet<string> = new Set(['agent-shell cyborg.agent']);

interface Declared {
  readonly version: string;
  readonly bundledOnly?: readonly string[];
}

const root = path.resolve(import.meta.dirname, '..', '..', 'plugins');
const dirs = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name));
/** Все объявления `provides` репозитория: плагин, контракт, версия и закрытые члены. */
const provided = dirs(root)
  .flatMap(dirs)
  .flatMap((dir) => {
    const manifest = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as { id: string; provides?: Record<string, string | Declared> };
    return Object.entries(manifest.provides ?? {}).map(([contract, entry]) => ({ id: manifest.id, contract, ...(typeof entry === 'string' ? { version: entry } : entry) }));
  });

describe('bundledOnly: перечень в манифестах', () => {
  it('каждый поставщик закрывает ровно члены из перечня, лишних пометок нет', () => {
    for (const p of provided.filter((entry) => !OUTSIDE.has(`${entry.id} ${entry.contract}`))) {
      const expected = [...(CLOSED[p.contract] ?? []), ...(OWN[`${p.id} ${p.contract}`] ?? [])];
      assert.deepEqual([...(p.bundledOnly ?? [])].toSorted(), expected.toSorted(), `${p.id}: ${p.contract}`);
    }
    for (const key of Object.keys(OWN)) assert.ok(provided.some((p) => `${p.id} ${p.contract}` === key), `нет поставщика ${key}`);
    for (const contract of Object.keys(CLOSED)) assert.ok(provided.some((p) => p.contract === contract), `у ${contract} нет поставщика`);
  });
});

interface Contracts {
  provide(name: string, version: string, impl: object): void;
  all(name: string, major: number): { impl: Record<string, () => Promise<string>> }[];
}
interface Ctx {
  contracts: Contracts;
  commands: { register(name: string, fn: (member: unknown) => unknown): void };
}

const manifest = (id: string, extra: Record<string, unknown>): Record<string, unknown> => ({ id, version: '1.0.0', engines: { cyborg: '^1' }, ...extra });
const consumer = (id: string, contract: string): Record<string, unknown> => ({
  manifest: manifest(id, { consumes: { [contract]: '^1' }, commands: { [`${id}.call`]: { args: ['string'] } } }),
  module: {
    activate: (ctx: Ctx) => void ctx.commands.register(`${id}.call`, (member) => ctx.contracts.all(contract, 1)[0]?.impl[String(member)]?.()),
  },
});

describe('bundledOnly на настоящем ядре', { skip }, () => {
  for (const p of provided.filter((entry) => entry.bundledOnly !== undefined)) {
    it(`${p.id}: ${p.contract} - сторонний получает отказ, плагин поставки - ответ`, async () => {
      if (!kit) throw new Error('тест-кит не подключён');
      const closed = p.bundledOnly ?? [];
      const impl = Object.fromEntries([...closed, 'open'].map((member) => [member, async () => `ответ ${member}`]));
      const provider = {
        manifest: manifest(p.id, { provides: { [p.contract]: { version: p.version, bundledOnly: closed } } }),
        module: { activate: (ctx: Ctx) => void ctx.contracts.provide(p.contract, p.version, impl) },
      };
      await using kernel = await kit.startKernel({
        plugins: [provider, consumer('friend', p.contract), consumer('acme-stranger', p.contract)],
        load: { reservedPrefixes: ['cyborg.'], bundled: [p.id, 'friend'] },
      });
      await kernel.waitForJournal({ kind: 'activated', pluginId: 'friend' });
      await kernel.waitForJournal({ kind: 'activated', pluginId: 'acme-stranger' });

      assert.equal(await kernel.run('acme-stranger.call', 'open'), 'ответ open', 'открытые члены доступны всем');
      for (const member of closed) {
        assert.equal(await kernel.run('friend.call', member), `ответ ${member}`);
        await assert.rejects(kernel.run('acme-stranger.call', member), /только плагинам поставки/, member);
      }
      const denied = kernel.journal.filter((e) => e.kind === 'denied').map((e) => `${String(e.pluginId)} ${String(e.method)} ${String(e.reason)}`);
      assert.deepEqual([...new Set(denied)].toSorted(), closed.map((member) => `acme-stranger ${p.contract}.${member} bundled-only`).toSorted());
    });
  }
});
