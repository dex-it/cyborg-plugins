// Перенос test/extensions-model.test.ts ai-cyborg: утверждения те же; вкладка «Хабы» приезжает с хабами (M-20).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ExtensionsReply, InstalledPlugin, McpServer, ProbeEntry } from '../shared.ts';
import {
  addableSource,
  defaultView,
  filterTree,
  flatten,
  installedTree,
  invocation,
  marketplaceTree,
  mcpTree,
  place,
  requestedDirs,
  slice,
  sourceLink,
  viewNote,
  type ExtContext,
  type ExtData,
  type ExtNode,
} from '../extensions-model.ts';
import { compileMatcher } from '../pattern.ts';

const A = '/w/repoA';
const B = '/w/repoB';
const C = '/w/repoC';
const ctx: ExtContext = { repos: [A, B, C], session: { root: A, repo: A } };

const plugin = (over: Partial<InstalledPlugin>): InstalledPlugin => ({
  id: 'p@mk',
  name: 'p',
  marketplace: 'mk',
  version: '1.0.0',
  scope: 'user',
  enabledGlobal: true,
  enabledIn: {},
  components: [{ kind: 'skill', name: 'hello', description: 'Привет' }],
  mcp: [],
  errors: [],
  ...over,
});

const reply = (over: Partial<ExtensionsReply> = {}): ExtensionsReply => ({
  claude: {},
  marketplaces: [
    {
      name: 'mk',
      source: 'github o/r',
      known: true,
      declaredBy: [],
      plugins: [
        { name: 'p', description: 'Плагин', version: '1.0.0', remote: false, components: [{ kind: 'skill', name: 'hello', description: 'Привет' }] },
        { name: 'far', description: 'Далёкий', remote: true, components: null },
      ],
    },
    { name: 'team', source: 'github team/x', known: false, declaredBy: [B], plugins: [] },
  ],
  plugins: [
    plugin({}),
    plugin({ id: 'q@mk', name: 'q', scope: 'project', dir: A, enabledIn: { [A]: true }, components: [] }),
    plugin({ id: 'r@mk', name: 'r', scope: 'local', dir: B, enabledIn: { [B]: false }, components: [] }),
    plugin({ id: 'c@mk', name: 'c', scope: 'project', dir: C, components: [] }),
  ],
  standalone: [
    { kind: 'skill', name: 'mine', description: 'Личный', scope: 'user' },
    { kind: 'skill', name: 'proj', description: 'Проектный', scope: 'project', dir: A },
    { kind: 'agent', name: 'add', description: 'Из другого репо', scope: 'project', dir: B },
  ],
  mcp: [
    { name: 'g', scope: 'user', transport: 'http', target: 'https://g.io' },
    { name: 'shared', scope: 'project', dir: A, transport: 'stdio', target: 'srv', approval: 'pending' },
    { name: 'other', scope: 'project', dir: B, transport: 'stdio', target: 'o', approval: 'approved' },
    { name: 'psrv', scope: 'plugin', plugin: 'q@mk', transport: 'stdio', target: 'x' },
  ] as McpServer[],
  problems: [],
  ...over,
});

const data = (r = reply(), over: Partial<ExtData> = {}): ExtData => ({ reply: r, health: new Map(), ...over });

const labels = (nodes: ExtNode[]): string[] => nodes.map((n) => n.label);
const walk = (nodes: ExtNode[]): ExtNode[] => nodes.flatMap((n) => [n, ...walk(n.children)]);

describe('области', () => {
  it('«Сессия» видит репозиторий сессии, доп. каталоги отдельно; «Везде» - ни одного репозитория', () => {
    assert.deepEqual(slice('session', ctx), { own: [A], added: [B, C] });
    assert.deepEqual(slice('project', ctx), { own: [A, B, C], added: [] });
    assert.deepEqual(slice('everywhere', ctx), { own: [], added: [] });
  });

  it('сессия в worktree: видны и worktree, и репозиторий запуска', () => {
    const wt: ExtContext = { repos: [A], session: { root: '/w/repoA/.claude/worktrees/x', repo: A } };
    assert.deepEqual(slice('session', wt).own, ['/w/repoA/.claude/worktrees/x', A]);
  });

  it('без сессии область «Сессия» совпадает с «Проектом», а по умолчанию - «Проект»', () => {
    const none: ExtContext = { repos: [A], session: null };
    assert.deepEqual(slice('session', none).own, [A]);
    assert.equal(defaultView(none), 'project');
    assert.equal(defaultView(ctx), 'session');
  });

  it('place: пользовательское видно везде, репозиторное - по области; MCP доп. каталогов не берётся', () => {
    assert.deepEqual(place('everywhere', ctx, 'user', undefined, 'config'), { group: 'user' });
    assert.equal(place('everywhere', ctx, 'project', A, 'config'), null);
    assert.deepEqual(place('session', ctx, 'local', A, 'config'), { group: 'dir', dir: A, added: false });
    assert.deepEqual(place('session', ctx, 'project', B, 'config'), { group: 'dir', dir: B, added: true });
    assert.equal(place('session', ctx, 'project', B, 'mcp'), null);
    assert.equal(place('project', ctx, 'project', '/w/чужой', 'config'), null);
    assert.deepEqual(place('everywhere', ctx, 'managed', undefined, 'mcp'), { group: 'managed' });
  });

  it('какие каталоги читать и подпись области', () => {
    assert.deepEqual(requestedDirs(ctx), [A, B, C]);
    assert.deepEqual(requestedDirs({ repos: [A], session: { root: '/w/x', repo: A } }), [A, '/w/x']);
    assert.match(viewNote('everywhere', ctx), /во всех проектах и воркспейсах/);
    assert.match(viewNote('session', ctx), /доп\. каталог/);
  });
});

describe('вкладка «Установленные»', () => {
  it('«Везде»: только пользовательские плагины и скиллы', () => {
    const tree = installedTree(data(), 'everywhere', ctx);
    assert.equal(tree.length, 1);
    assert.match(tree[0]!.label, /^Везде/);
    assert.deepEqual(labels(tree[0]!.children), ['p', '/mine']);
  });

  it('«Сессия»: пользователь, репозиторий сессии, затем доп. каталоги', () => {
    const tree = installedTree(data(), 'session', ctx);
    assert.deepEqual(labels(tree), ['Везде · для вас во всех проектах', 'Сессия · repoA', 'Доп. каталог · repoB', 'Доп. каталог · repoC']);
    assert.deepEqual(labels(tree[1]!.children), ['q', '/proj']);
    assert.deepEqual(labels(tree[2]!.children), ['r', 'add']);
  });

  it('«Проект»: каждый репозиторий своей группой в порядке проекта', () => {
    const tree = installedTree(data(), 'project', ctx);
    assert.deepEqual(labels(tree).slice(1), ['Проект · repoA', 'Проект · repoB', 'Проект · repoC']);
  });

  it('метки: область, выключен, у плагина состав с вызовом /плагин:скилл и кнопка удаления', () => {
    const p = walk(installedTree(data(), 'project', ctx)).find((n) => n.label === 'r')!;
    assert.deepEqual(p.badges, ['локально', 'выключен']);
    const user = walk(installedTree(data(), 'everywhere', ctx)).find((n) => n.label === 'p')!;
    assert.deepEqual(labels(user.children), ['/p:hello']);
    assert.deepEqual(user.actions.map((a) => a.label), ['Удалить…', 'GitHub ↗']);
  });

  it('плагин организации и на сессию не удаляется из окна', () => {
    const r = reply({ plugins: [plugin({ id: 'm@mk', name: 'm', scope: 'managed' }), plugin({ id: 's@mk', name: 's', scope: 'session' })] });
    for (const n of walk(installedTree(data(r), 'everywhere', ctx)).filter((x) => x.kind === 'plugin')) assert.deepEqual(n.actions.map((a) => a.action.type), ['open-url'], n.label);
  });

  it('выключенный пользовательский плагин: «выключен» или «выключен в …» по репозиториям', () => {
    const r = reply({ plugins: [plugin({ enabledGlobal: true, enabledIn: { [A]: true, [B]: false, [C]: true } })] });
    const state = (view: 'everywhere' | 'project' | 'session') => walk(installedTree(data(r), view, ctx)).find((n) => n.label === 'p')!.badges;
    assert.deepEqual(state('everywhere'), ['везде']);
    assert.deepEqual(state('project'), ['везде', 'выключен в repoB']);
    assert.deepEqual(state('session'), ['везде']);
  });
});

describe('вкладка «Магазины»', () => {
  it('магазин → плагин → состав; удалённый плагин с пометкой о составе', () => {
    const tree = marketplaceTree(data(), 'everywhere', ctx);
    assert.deepEqual(labels(tree), ['mk']);
    const [p, far] = tree[0]!.children;
    assert.deepEqual(labels(p!.children), ['/p:hello']);
    assert.match(far!.children[0]!.label, /после установки/);
    assert.ok(far!.actions.some((a) => a.label === 'Установить…'));
  });

  it('метка «установлен» берётся из области; магазин, названный репозиторием, виден в его области', () => {
    const p = marketplaceTree(data(), 'everywhere', ctx)[0]!.children[0];
    assert.deepEqual(p!.badges, ['установлен · везде']);
    assert.deepEqual(labels(marketplaceTree(data(), 'everywhere', ctx)), ['mk']);
    assert.deepEqual(labels(marketplaceTree(data(), 'project', ctx)), ['mk', 'team']);
    assert.deepEqual(labels(marketplaceTree(data(), 'session', { ...ctx, session: { root: A, repo: A } })), ['mk', 'team'], 'repoB - доп. каталог: extraKnownMarketplaces оттуда подхватывается');
  });

  it('у подключённого магазина «Отключить…» со списком плагинов, которые удалятся; у названного - «Подключить»', () => {
    const [mk, team] = marketplaceTree(data(), 'project', ctx);
    const remove = mk!.actions[0]!.action;
    assert.equal(remove.type, 'market-remove');
    assert.deepEqual(remove.type === 'market-remove' ? remove.installed.sort() : [], ['c@mk', 'p@mk', 'q@mk', 'r@mk']);
    assert.equal(team!.actions[0]!.label, 'Подключить');
    assert.deepEqual(team!.actions[0]!.action, { type: 'market-add', source: 'team/x', name: 'team' });
  });

  it('у неподключённого магазина плагины не устанавливаются', () => {
    const r = reply({ marketplaces: [{ name: 'x', source: 'github a/b', known: false, declaredBy: [A], plugins: [{ name: 'z', description: '', remote: true, components: null }] }] });
    assert.deepEqual(walk(marketplaceTree(data(r), 'project', ctx)).flatMap((n) => n.actions.map((a) => a.label)), ['Подключить', 'GitHub ↗']);
  });
});

describe('вкладка «MCP»', () => {
  it('серверы по областям; доп. каталоги и чужие репозитории не попадают в «Сессию»', () => {
    const tree = mcpTree(data(), 'session', ctx);
    const names = walk(tree).filter((n) => n.kind === 'mcp').map((n) => n.label);
    assert.deepEqual(names.sort(), ['g', 'psrv', 'shared']);
  });

  it('«Проект» показывает серверы всех репозиториев, «Везде» - только пользовательские', () => {
    assert.deepEqual(walk(mcpTree(data(), 'project', ctx)).filter((n) => n.kind === 'mcp').map((n) => n.label).sort(), ['g', 'other', 'psrv', 'shared']);
    assert.deepEqual(walk(mcpTree(data(), 'everywhere', ctx)).filter((n) => n.kind === 'mcp').map((n) => n.label), ['g']);
  });

  it('подпись, одобрение и результат проверки связи; коннекторы claude.ai появляются только после проверки', () => {
    const health = new Map<string, ProbeEntry>([
      ['shared', { name: 'shared', health: 'pending' }],
      ['claude.ai Gmail', { name: 'claude.ai Gmail', health: 'connected' }],
    ]);
    const nodes = walk(mcpTree(data(reply(), { health }), 'everywhere', ctx));
    assert.ok(nodes.some((n) => n.label === 'claude.ai Gmail' && n.badges.includes('подключён')));
    const shared = walk(mcpTree(data(reply(), { health }), 'session', ctx)).find((n) => n.label === 'shared')!;
    assert.equal(shared.detail, 'stdio · srv');
    assert.deepEqual(shared.badges, ['проект', 'ждёт одобрения', 'ждёт одобрения']);
    assert.ok(!walk(mcpTree(data(), 'everywhere', ctx)).some((n) => n.label.startsWith('claude.ai')));
  });
});

describe('addableSource', () => {
  it('адрес для marketplace add из подписи источника', () => {
    assert.equal(addableSource('github o/r'), 'o/r');
    assert.equal(addableSource('directory /srv/m'), null);
    assert.equal(addableSource(''), null);
  });
});

describe('фильтр и строки', () => {
  const matcher = (q: string, regex = false) => {
    const m = compileMatcher(q, { regex, caseSensitive: false });
    assert.ok(m.ok);
    return m as Extract<typeof m, { ok: true }>;
  };

  it('без запроса дерево не меняется; с запросом остаются совпавшие и их предки, ветки раскрыты', () => {
    const tree = marketplaceTree(data(), 'everywhere', ctx);
    assert.equal(filterTree(tree, null), tree);
    const found = filterTree(tree, matcher('hello'));
    assert.deepEqual(labels(found), ['mk']);
    assert.deepEqual(labels(found[0]!.children), ['p']);
    assert.equal(found[0]!.open, true);
    assert.equal(filterTree(tree, matcher('нет такого')).length, 0);
  });

  it('совпало имя плагина - виден и его состав; подписи групп и сносок не ищутся', () => {
    const tree = installedTree(data(), 'project', ctx);
    assert.equal(filterTree(tree, matcher('repoA')).length, 0, 'название группы не совпадение');
    const found = filterTree(tree, matcher('^p$', true));
    assert.deepEqual(labels(walk(found)), ['Везде · для вас во всех проектах', 'p', '/p:hello']);
  });

  it('по описанию тоже ищется', () => {
    assert.ok(walk(filterTree(installedTree(data(), 'project', ctx), matcher('проектный'))).some((n) => n.label === '/proj'));
  });

  it('flatten: раскрытие по умолчанию, выбор человека сильнее, предел строк', () => {
    const tree = installedTree(data(), 'project', ctx);
    const base = flatten(tree, new Map(), 100);
    assert.ok(base.rows.some((r) => r.node.label === 'p' && r.expanded === false), 'плагин свёрнут, пока не раскрыт');
    assert.ok(base.rows.every((r) => r.node.label !== '/p:hello'));
    const open = flatten(tree, new Map([[base.rows.find((r) => r.node.label === 'p')!.node.key, true]]), 100);
    assert.ok(open.rows.some((r) => r.node.label === '/p:hello'));
    const closed = flatten(tree, new Map([[tree[0]!.key, false]]), 100);
    assert.ok(closed.rows.length < base.rows.length);
    const limited = flatten(tree, new Map(), 3);
    assert.equal(limited.rows.length, 3);
    assert.ok(limited.hidden > 0);
  });

  it('вызов: скилл и команда с косой чертой, агент без неё', () => {
    assert.equal(invocation('pl', { kind: 'skill', name: 's', description: '' }), '/pl:s');
    assert.equal(invocation(null, { kind: 'command', name: 'c', description: '' }), '/c');
    assert.equal(invocation('pl', { kind: 'agent', name: 'a', description: '' }), 'pl:a');
  });

  it('ключи узлов уникальны во всех вкладках', () => {
    const all = [...marketplaceTree(data(), 'project', ctx), ...installedTree(data(), 'project', ctx), ...mcpTree(data(), 'project', ctx)];
    const keys = walk(all).map((n) => n.key);
    assert.equal(new Set(keys).size, keys.length);
  });
});

// Из test/extensions-usage.test.ts ai-cyborg (FR-14016); проверка кнопки у записи хаба приезжает с хабами (M-20).
describe('ссылка на магазин', () => {
  it('источник GitHub, git по https и ssh, raw-файл каталога ведут на страницу репозитория', () => {
    assert.deepEqual(sourceLink('github o/r'), { label: 'GitHub', url: 'https://github.com/o/r' });
    assert.deepEqual(sourceLink('git https://github.com/o/r.git'), { label: 'GitHub', url: 'https://github.com/o/r' });
    assert.deepEqual(sourceLink('git github.com:o/r.git'), { label: 'GitHub', url: 'https://github.com/o/r' });
    assert.deepEqual(sourceLink('git ssh://github.com/o/r.git'), { label: 'GitHub', url: 'https://github.com/o/r' });
    assert.equal(sourceLink('git ssh://gitlab.com/g/x.git'), null);
    assert.deepEqual(sourceLink('url https://raw.githubusercontent.com/o/r/main/marketplace.json'), { label: 'GitHub', url: 'https://github.com/o/r' });
  });

  it('другой https-хост открывается как есть, путь на диске ссылки не даёт', () => {
    assert.deepEqual(sourceLink('git https://gitlab.com/g/x.git'), { label: 'Открыть', url: 'https://gitlab.com/g/x' });
    assert.equal(sourceLink('directory /home/me/mk'), null);
    assert.equal(sourceLink('git file:///srv/mk'), null);
  });

  it('кнопка перехода у магазина и установленного плагина', () => {
    const link = (n: ExtNode | undefined) => n?.actions.find((a) => a.action.type === 'open-url')?.action;
    const only = reply({ marketplaces: [{ name: 'mk', source: 'github o/r', known: true, declaredBy: [], plugins: [] }], plugins: [plugin({})] });
    assert.deepEqual(link(marketplaceTree(data(only), 'everywhere', ctx)[0]), { type: 'open-url', url: 'https://github.com/o/r' });
    assert.deepEqual(link(walk(installedTree(data(only), 'everywhere', ctx)).find((n) => n.kind === 'plugin')), { type: 'open-url', url: 'https://github.com/o/r' });
  });
});
