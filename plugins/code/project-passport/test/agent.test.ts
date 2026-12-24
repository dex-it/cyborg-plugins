// Перенос проверок пробы и настройки из test/passport.test.ts ai-cyborg (0406ec7). Утверждения сохранены; вместо prepareProbe + registerProbe идёт
// `probe()` (он сам открывает и записывает вкладку), вместо номеров вкладок - строки id, вместо node:fs - шлюз ядра.
// Worktree обычно лежит в `<репозиторий>/.claude/worktrees/` (так его заводит session-isolation); связанное вне репозиториев читается по `workspace.worktrees`.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PassportAgent, NO_CLAUDE_TEXT, type LaunchPlan } from '../agent.ts';
import { loadState, parseState, saveState } from '../files.ts';
import { CAPABILITIES, type PassportView } from '../model.ts';
import { fixPrompt } from '../prompts.ts';
import { PassportService } from '../service.ts';
import { closePassportItemTool, listPassportItemsTool, probeOutcome, reportPassportTool, sourceResolves, validateCloseItem, validateProbeReport } from '../tools.ts';
import { gitCommonDir, sessionTree } from '../tree.ts';
import { DOC, fixture, type Fixture } from './kit.ts';

interface Rig extends AsyncDisposable {
  readonly f: Fixture;
  readonly dirs: string[];
  readonly service: PassportService;
  readonly agent: PassportAgent;
  /** Открытые вкладки: id и что в них запущено. */
  readonly launched: (LaunchPlan & { id: string })[];
  readonly events: string[];
  readonly revealed: string[];
  /** Вкладки, которых больше нет: reveal отказывает. */
  readonly dead: Set<string>;
  claude: boolean;
  tree: ((repo: string) => string) | undefined;
}

async function rig(repos = 1): Promise<Rig> {
  const f = await fixture({ repos });
  const marks = new Map<string, string>();
  const launched: (LaunchPlan & { id: string })[] = [];
  const events: string[] = [];
  const revealed: string[] = [];
  const dead = new Set<string>();
  const service = new PassportService({
    fs: f.fs,
    project: async (id) => (id === 'p' ? { id: 'p', name: 'P', repos: f.dirs } : null),
    marked: async (id) => marks.get(id) ?? null,
    setMain: async (id, repo) => void marks.set(id, repo),
  });
  const state = { claude: true, tree: undefined as Rig['tree'] };
  const agent = new PassportAgent({
    service,
    fs: f.fs,
    unavailable: async () => (state.claude ? null : NO_CLAUDE_TEXT),
    create: async (plan) => {
      const id = `s${launched.length + 1}`;
      launched.push({ ...plan, id });
      return id;
    },
    reveal: async (id) => {
      if (dead.has(id)) throw new Error('вкладки нет');
      revealed.push(id);
    },
    tree: async (_id, repo) => state.tree?.(repo) ?? repo,
    changed: (projectId) => void events.push(projectId),
  });
  return {
    f,
    dirs: f.dirs,
    service,
    agent,
    launched,
    events,
    revealed,
    dead,
    get claude() {
      return state.claude;
    },
    set claude(value) {
      state.claude = value;
    },
    get tree() {
      return state.tree;
    },
    set tree(value) {
      state.tree = value;
    },
    [Symbol.asyncDispose]: () => f[Symbol.asyncDispose](),
  };
}

const view = (r: Rig): Promise<PassportView> => r.service.view('p');
const capOf = async (r: Rig, id: string) => (await view(r)).capabilities.find((c) => c.id === id);
const openFix = (r: Rig, capability = 'why'): Promise<string> => r.agent.fix('p', capability, r.dirs[0]);
const fillAll = (r: Rig, repo = r.dirs[0] as string) => {
  for (const cap of CAPABILITIES) r.f.put(repo, cap.file, DOC);
};
const stateText = (r: Rig, repo = r.dirs[0] as string): string | null => {
  const file = path.join(r.f.passportDir(repo), 'state.json');
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
};
const closeArgs = (repo: string, over: Record<string, unknown> = {}) => ({ id: 'why', repo, answer: 'зафиксировано в docs/a.md', source: 'docs/a.md:1', ...over });
const allFound = CAPABILITIES.map((c) => ({ id: c.id, outcome: 'found', answer: 'ответ', source: 'docs/a.md:2' }));
const closedOf = async (r: Rig, repo: string) => (await loadState(r.f.fs, repo)).state.closed;

describe('проба агента', () => {
  it('источник: файл есть, каталог, строка за концом, путь вне копии, символьная ссылка наружу', async () => {
    await using r = await rig();
    const repo = r.dirs[0] as string;
    symlinkSync('/etc/hosts', path.join(repo, 'link'));
    const ok = (source: string) => sourceResolves(r.f.fs, source, [repo]);
    assert.equal(await ok('docs/a.md'), true);
    assert.equal(await ok('docs/a.md:3'), true);
    assert.equal(await ok('docs/a.md:4'), false);
    assert.equal(await ok('docs/a.md:0'), false);
    assert.equal(await ok('docs'), false);
    assert.equal(await ok('docs/нет.md'), false);
    assert.equal(await ok('../outside'), false);
    assert.equal(await ok('/etc/hosts'), false);
    assert.equal(await ok('link'), false);
  });

  it('исход пробы: нашёл с источником, выдумывает, не знает', async () => {
    await using r = await rig();
    const of = (outcome: 'found' | 'unknown', source: string) => probeOutcome(r.f.fs, { id: 'why', outcome, answer: 'a', source }, r.dirs);
    assert.equal(await of('found', 'docs/a.md:1'), 'found');
    assert.equal(await of('found', 'docs/нет.md'), 'invented');
    assert.equal(await of('found', ''), 'invented');
    assert.equal(await of('unknown', ''), 'unknown');
  });

  it('report_passport: проверка аргументов', () => {
    const ids = ['why', 'done'];
    assert.match(String(validateProbeReport({}, ids)), /массив/);
    assert.match(String(validateProbeReport({ capabilities: [{ id: 'nope', outcome: 'found' }] }, ids)), /не участвует/);
    assert.match(String(validateProbeReport({ capabilities: [{ id: 'why', outcome: 'found' }, { id: 'why', outcome: 'found' }] }, ids)), /дважды/);
    assert.match(String(validateProbeReport({ capabilities: [{ id: 'why', outcome: 'maybe' }] }, ids)), /outcome/);
    assert.match(String(validateProbeReport({ capabilities: [{ id: 'why', outcome: 'found' }] }, ids)), /done/);
    assert.equal(Array.isArray(validateProbeReport({ capabilities: [{ id: 'why', outcome: 'unknown' }, { id: 'done', outcome: 'found', answer: 'x', source: 'a' }] }, ids)), true);
  });

  it('итог пишет исходы в состояние, смысловая ждёт подтверждения, «Подтвердить» и «Не то», файлы не тронуты', async () => {
    await using r = await rig();
    const repo = r.dirs[0] as string;
    fillAll(r);
    const id = await r.agent.probe('p');
    assert.equal(r.launched[0]?.cwd, repo);
    assert.match(String(r.launched[0]?.prompt), /report_passport/);
    assert.equal(r.agent.isProbe(id), true);
    await assert.rejects(r.agent.probe('p'), /Проба идёт/);
    await assert.rejects(r.agent.report(id, { capabilities: [{ id: 'why', outcome: 'unknown' }] }), /нет ответа/);
    assert.equal(r.agent.isProbe(id), true);
    const all = [...allFound];
    all[1] = { id: 'behavior', outcome: 'found', answer: 'выдумка', source: 'docs/нет.md' };
    all[3] = { id: 'domain', outcome: 'unknown', answer: '', source: '' };
    r.events.length = 0;
    const text = await r.agent.report(id, { capabilities: all });
    assert.match(text, /нашёл с источником 10, выдумывает 1, не знает 1/);
    assert.equal(r.agent.isProbe(id), false);
    let now = await view(r);
    const reasons = (cap: string) => now.capabilities.find((c) => c.id === cap)?.reasons;
    assert.deepEqual(reasons('behavior'), ['выдумывает']);
    assert.deepEqual(reasons('domain'), ['не знает']);
    assert.deepEqual(reasons('why'), ['ждёт подтверждения']);
    assert.deepEqual(reasons('architecture'), []);
    const semantic = CAPABILITIES.filter((c) => c.semantic).length;
    assert.equal(now.count, 2 + semantic);
    now = await r.service.act('p', { op: 'confirmAnswer', capability: 'why', repo });
    assert.deepEqual(reasons('why'), []);
    now = await r.service.act('p', { op: 'rejectAnswer', capability: 'done', repo });
    assert.deepEqual(reasons('done'), ['выдумывает']);
    assert.equal(r.f.porcelain(repo).trim().split('\n').every((l) => l.includes('.cyborg/')), true);
    assert.ok(r.events.includes('p'));
  });

  it('закрытая до итога вкладка оставляет прежние исходы и называет причину', async () => {
    await using r = await rig();
    r.agent.sessionEnded(await r.agent.probe('p'));
    const status = await r.agent.status('p');
    assert.equal(status.probing, false);
    assert.match(String(status.probeNote), /Проба прервана/);
    assert.equal((await loadState(r.f.fs, r.dirs[0] as string)).state.probe, null);
  });

  it('несколько репозиториев: вкладка в главном, остальные добавочными каталогами; без отметки главного пробы нет', async () => {
    await using r = await rig(2);
    const [a, b] = r.dirs as [string, string];
    await assert.rejects(r.agent.probe('p'), /Отметьте главный репозиторий/);
    await r.service.act('p', { op: 'setMain', repo: b });
    await r.agent.probe('p');
    assert.deepEqual([r.launched[0]?.cwd, r.launched[0]?.addDirs], [b, [a]]);
  });

  it('без claude проба и исправление отказывают с причиной, проверка файлов идёт', async () => {
    await using r = await rig();
    r.claude = false;
    assert.equal((await r.agent.status('p')).agentUnavailable, NO_CLAUDE_TEXT);
    await assert.rejects(r.agent.probe('p'), /Нет CLI claude/);
    await assert.rejects(openFix(r), /Нет CLI claude/);
    assert.equal((await view(r)).count, 12);
    assert.equal(r.launched.length, 0);
  });
});

describe('инструменты по вкладкам', () => {
  it('report_passport отдаётся только вкладке пробы, список и закрытие - только вкладке настройки; чужой сессии и без сессии - ничего', async () => {
    await using r = await rig();
    const names = async (id: string | undefined) => (await r.agent.tools(id)).map((t) => t.name);
    const probe = await r.agent.probe('p');
    const fix = await openFix(r);
    assert.deepEqual(await names(probe), ['report_passport']);
    assert.deepEqual(await names(fix), ['list_passport_items', 'close_passport_item']);
    assert.deepEqual(await names('чужая'), []);
    assert.deepEqual(await names(undefined), []);
    assert.equal((await r.agent.call('list_passport_items', {}, probe)).isError, true);
    assert.equal((await r.agent.call('report_passport', {}, fix)).isError, true);
  });

  it('настройка: инструменты - только список и закрытие, «Не нужно» агенту не отдаётся', () => {
    const names = [reportPassportTool(), listPassportItemsTool(), closePassportItemTool(['/r'])].map((t) => t.name);
    assert.ok(names.includes('list_passport_items') && names.includes('close_passport_item'));
    assert.ok(!names.some((n) => /not_needed|needed/.test(n)));
  });
});

describe('сессия настройки', () => {
  it('промпт: цель и мерило, цикл пункта, три условия закрытия, пропуск, «стоп», план до правок', () => {
    const cap = CAPABILITIES.find((c) => c.id === 'architecture');
    assert.ok(cap);
    const text = fixPrompt(cap, '/r');
    for (const pattern of [
      /^Настройка паспорта проекта/,
      /легко, чётко и консистентно получал/,
      /architecture\.md/,
      /list_passport_items/,
      /close_passport_item/,
      /по одному/,
      /не противоречит другим пунктам/,
      /человек согласился словами/,
      /отвечает на вопрос способности без домысла/,
      /вопросами по одному/,
      /Не спрашивай человека о том, что видно в проекте/,
      /Перечитай документы пунктов, закрытых в этой сессии/,
      /закрывать нечего/,
      /сам вызови list_passport_items и предложи человеку следующий/,
      /пропусти его до конца сессии/,
      /кнопкой «Не нужно»/,
      /«стоп»/,
      /ПЛАН/,
      /До подтверждения плана человеком файлы не правь/,
      /не описание проекта, а указатель/,
      /документ положи в проект/,
      /Не коммить и не сливай/,
    ])
      assert.match(text, pattern);
    assert.ok(!text.includes('Кандидатов в скиллы нет'), 'нет противоречия про скиллы');
    for (const reason of ['файла нет', 'есть ⚠', '≈ не подтверждено', 'нет ссылки на документ проекта']) assert.ok(text.includes(reason), reason);
  });

  it('промпт на всю сессию начинается с нажатого пункта; негодные способность и репозиторий - отказ', async () => {
    await using r = await rig();
    await assert.rejects(r.agent.fix('p', 'nope', r.dirs[0]), /Некорректные/);
    await assert.rejects(r.agent.fix('p', 'why', '/somewhere/else'), /Некорректные/);
    const id = await openFix(r, 'architecture');
    assert.equal(r.agent.isFix(id), true);
    assert.equal(r.launched[0]?.cwd, r.dirs[0]);
    assert.match(String(r.launched[0]?.prompt), /^Настройка паспорта проекта/);
    assert.match(String(r.launched[0]?.prompt), /id architecture/);
    assert.match(String(r.launched[0]?.prompt), /architecture\.md/);
  });

  it('validateCloseItem: неизвестный id, чужой repo, пустые answer и source, длинное режется', () => {
    const repos = ['/a'];
    assert.match(String(validateCloseItem({ id: 'nope', repo: '/a', answer: 'x', source: 'y' }, repos)), /способности nope нет/);
    assert.match(String(validateCloseItem({ id: 'why', repo: '/b', answer: 'x', source: 'y' }, repos)), /не входит в проект/);
    assert.match(String(validateCloseItem({ id: 'why', repo: '/a', answer: '  ', source: 'y' }, repos)), /answer пуст/);
    assert.match(String(validateCloseItem({ id: 'why', repo: '/a', answer: 'x', source: ' ' }, repos)), /source пуст/);
    assert.match(String(validateCloseItem('x', repos)), /объект/);
    const ok = validateCloseItem({ id: 'why', repo: '/a', answer: ' ' + 'я'.repeat(3000), source: 's'.repeat(900) }, repos);
    assert.ok(typeof ok === 'object' && ok.answer.length === 2000 && ok.source.length === 500);
  });

  it('список пунктов: способности с пробелом без снятых «Не нужно», числом как у точки; вкладка не настройки - отказ', async () => {
    await using r = await rig();
    const repo = r.dirs[0] as string;
    fillAll(r);
    rmSync(path.join(r.f.passportDir(repo), 'why.md'));
    r.f.put(repo, 'behavior.md', `${DOC} ⚠`);
    rmSync(path.join(r.f.passportDir(repo), 'upkeep.md'));
    await r.service.act('p', { op: 'notNeeded', capability: 'upkeep' });
    await assert.rejects(r.agent.items('s1'), /не ведёт настройку/);
    const id = await openFix(r);
    const list = JSON.parse(await r.agent.items(id));
    assert.equal(list.tree, repo);
    assert.deepEqual(list.items.map((i: { id: string }) => i.id), ['why', 'behavior']);
    assert.deepEqual(list.items[0], { id: 'why', name: 'Зачем и для кого', question: 'Зачем продукт и для кого он?', repo, reasons: ['файла нет'], semantic: true, closable: true });
    assert.deepEqual(list.items[1].reasons, ['есть ⚠']);
    assert.deepEqual(list.pointers, []);
    assert.equal(list.items.length + list.pointers.length, (await view(r)).count);
    const before = stateText(r);
    await r.agent.items(id);
    assert.equal(stateText(r), before, 'список ничего не пишет');
  });

  it('пробелов нет - «Открытых пунктов нет.»; несколько репозиториев без главного - заметка, указатель - пункт без закрытия', async () => {
    {
      await using r = await rig();
      fillAll(r);
      assert.equal(await r.agent.items(await openFix(r)), 'Открытых пунктов нет.');
    }
    await using g = await rig(2);
    const [a, b] = g.dirs as [string, string];
    for (const cap of CAPABILITIES) {
      g.f.put(a, cap.file, DOC);
      if (cap.group === 'tech') g.f.put(b, cap.file, DOC);
    }
    const id = await openFix(g);
    assert.match(await g.agent.items(id), /Главный репозиторий не отмечен/);
    await g.service.act('p', { op: 'setMain', repo: a });
    const list = JSON.parse(await g.agent.items(id));
    assert.deepEqual(list.items, []);
    assert.equal(list.pointers.length, 1);
    assert.equal(list.pointers[0].repo, b);
    assert.equal(list.pointers[0].closable, false);
    assert.match(list.pointers[0].text, /нет ссылки на index\.md главного/);
  });

  it('закрытие: каждый отказ - причина и state.json прежний', async () => {
    await using r = await rig(2);
    const [a, b] = r.dirs as [string, string];
    fillAll(r, a);
    for (const cap of CAPABILITIES) if (cap.group === 'tech') r.f.put(b, cap.file, DOC);
    r.f.put(a, 'why.md', DOC + ' ⚠');
    r.f.put(a, 'behavior.md', DOC + ' ≈');
    r.f.put(a, 'done.md', 'описание без ссылки');
    rmSync(path.join(r.f.passportDir(a), 'domain.md'));
    const id = await openFix(r);
    const refused = async (args: unknown, re: RegExp) => {
      const before = [stateText(r, a), stateText(r, b)];
      await assert.rejects(r.agent.close(id, args), re);
      assert.deepEqual([stateText(r, a), stateText(r, b)], before);
    };
    await refused(closeArgs(a), /Отметьте главный репозиторий/);
    await r.service.act('p', { op: 'setMain', repo: a });
    await refused(closeArgs(a, { id: 'nope' }), /способности nope нет/);
    await refused(closeArgs('/нет/такого'), /не входит в проект/);
    await refused(closeArgs(a, { answer: ' ' }), /answer пуст/);
    await refused(closeArgs(a, { source: '' }), /source пуст/);
    await refused(closeArgs(b), /главном репозитории/);
    await refused(closeArgs(a, { id: 'autonomy' }), /нет пробела/);
    await refused(closeArgs(a), /есть ⚠/);
    await refused(closeArgs(a, { id: 'behavior' }), /≈ не подтверждено/);
    await refused(closeArgs(a, { id: 'done' }), /нет ссылки на документ проекта/);
    await refused(closeArgs(a, { id: 'domain' }), /файла нет/);
    await r.service.act('p', { op: 'notNeeded', capability: 'delivery' });
    await refused(closeArgs(a, { id: 'delivery' }), /Не нужно/);
    r.f.put(a, 'why.md', DOC);
    // без исхода пробы пробела при рабочей ссылке нет (D-40): закрывать нечего
    await refused(closeArgs(a), /нет пробела/);
    await saveState(r.f.fs, a, (s) => {
      s.probe = { at: 'x', outcomes: { why: { outcome: 'unknown', answer: '', source: '' } } };
    });
    await refused(closeArgs(a, { source: 'docs/нет.md' }), /Источник docs\/нет\.md не найден/);
    await refused(closeArgs(a, { source: 'docs/a.md:99' }), /не найден/);
    await refused(closeArgs(a, { source: 'docs' }), /не найден/);
    await refused(closeArgs(a, { source: '../вне' }), /не найден/);
    await r.agent.probe('p');
    await refused(closeArgs(a), /Идёт проба/);
    await assert.rejects(r.agent.close('чужая', closeArgs(a)), /не ведёт настройку/);
  });

  it('закрытие смысловой способности вместо «Подтвердить»: ждёт подтверждения снято, подтверждение пробы не тронуто, правка файла переоткрывает', async () => {
    await using r = await rig();
    const repo = r.dirs[0] as string;
    fillAll(r);
    await r.agent.report(await r.agent.probe('p'), { capabilities: allFound });
    const semantic = CAPABILITIES.filter((c) => c.semantic).length;
    let now = await view(r);
    assert.equal(now.count, semantic);
    const id = await openFix(r);
    r.events.length = 0;
    const text = await r.agent.close(id, closeArgs(repo));
    assert.match(text, new RegExp(`Открытых пунктов: ${semantic - 1}\\.`));
    assert.match(text, /list_passport_items/);
    assert.deepEqual(r.events, ['p']);
    now = await view(r);
    assert.equal(now.count, semantic - 1);
    const why = now.capabilities.find((c) => c.id === 'why');
    assert.equal(why?.closed, true);
    assert.deepEqual(why?.reasons, []);
    assert.equal(why?.gap, false);
    assert.equal(why?.probe?.confirmed, undefined);
    const entry = (await closedOf(r, repo)).why;
    assert.equal(entry?.answer, 'зафиксировано в docs/a.md');
    assert.equal(entry?.source, 'docs/a.md:1');
    await assert.rejects(r.agent.close(id, closeArgs(repo)), /уже закрыт/);
    const list = JSON.parse(await r.agent.items(id));
    assert.ok(!list.items.some((i: { id: string }) => i.id === 'why'));
    assert.equal(r.f.porcelain(repo).trim().split('\n').every((l) => l.includes('.cyborg/passport/')), true);
    assert.equal(execFileSync('git', ['-C', repo, 'diff', '--stat'], { encoding: 'utf8' }), '');
    // «Подтвердить» работает как прежде и не трогает закрытие
    await r.service.act('p', { op: 'confirmAnswer', capability: 'why', repo });
    assert.ok((await closedOf(r, repo)).why);
    // правка файла: закрытие снято, пробел по пробе вернулся (подтверждение снято «Не то»)
    await r.service.act('p', { op: 'rejectAnswer', capability: 'why', repo });
    r.f.put(repo, 'why.md', `${DOC} правка`);
    const again = await capOf(r, 'why');
    assert.equal(again?.closed, false);
    assert.deepEqual(again?.reasons, ['выдумывает']);
  });

  it('закрытие не заменяет пробел по файлам: ссылка сломалась после закрытия - пробел вернулся', async () => {
    await using r = await rig();
    const repo = r.dirs[0] as string;
    fillAll(r);
    r.f.put(repo, 'why.md', '[Док](../../docs/b.md)');
    writeFileSync(path.join(repo, 'docs', 'b.md'), 'b\n');
    await r.agent.report(await r.agent.probe('p'), { capabilities: allFound });
    await r.agent.close(await openFix(r), closeArgs(repo));
    rmSync(path.join(repo, 'docs', 'b.md'));
    const why = await capOf(r, 'why');
    assert.equal(why?.closed, true);
    assert.deepEqual(why?.reasons, ['нет ссылки на документ проекта']);
    assert.equal(why?.gap, true);
  });

  it('найденный пробой ответ не заменяет файл при закрытии: файла нет - отказ', async () => {
    await using r = await rig();
    await r.agent.report(await r.agent.probe('p'), { capabilities: allFound });
    const id = await openFix(r);
    const before = stateText(r);
    await assert.rejects(r.agent.close(id, closeArgs(r.dirs[0] as string)), /файла нет/);
    assert.equal(stateText(r), before);
  });

  it('итог новой пробы снимает закрытия во всех репозиториях; прерванная проба не снимает; неглавный без закрытий state.json не получает', async () => {
    const unknown = CAPABILITIES.map((c) => ({ id: c.id, outcome: 'unknown' }));
    {
      await using r = await rig(2);
      const [a, b] = r.dirs as [string, string];
      for (const cap of CAPABILITIES) {
        r.f.put(a, cap.file, DOC);
        if (cap.group === 'tech') r.f.put(b, cap.file, DOC);
      }
      await r.service.act('p', { op: 'setMain', repo: a });
      await openFix(r);
      const mark = { hash: 'x', answer: '', source: '', at: '' };
      await saveState(r.f.fs, a, (s) => {
        s.closed.why = mark;
        s.closed.architecture = mark;
      });
      await saveState(r.f.fs, b, (s) => {
        s.closed.architecture = mark;
      });
      r.agent.sessionEnded(await r.agent.probe('p'));
      assert.deepEqual(Object.keys(await closedOf(r, a)).sort(), ['architecture', 'why']);
      assert.deepEqual(Object.keys(await closedOf(r, b)), ['architecture']);
      const id = await r.agent.probe('p');
      await assert.rejects(r.agent.report(id, { capabilities: [] }), /нет ответа/);
      assert.deepEqual(Object.keys(await closedOf(r, a)).sort(), ['architecture', 'why'], 'отказ по форме закрытий не снимает');
      await r.agent.report(id, { capabilities: unknown });
      assert.deepEqual(await closedOf(r, a), {});
      assert.deepEqual(await closedOf(r, b), {});
    }
    await using c = await rig(2);
    await c.service.act('p', { op: 'setMain', repo: c.dirs[0] });
    await c.agent.report(await c.agent.probe('p'), { capabilities: unknown });
    assert.equal(stateText(c, c.dirs[1] as string), null);
    assert.equal(c.f.porcelain(c.dirs[1] as string), '');
  });

  it('дерево сессии: файлы из worktree, состояние из рабочей копии; закрытие пишется в рабочую копию и засчитывается окном после слияния файла', async () => {
    await using r = await rig();
    const repo = r.dirs[0] as string;
    const tree = path.join(repo, '.claude', 'worktrees', 'wt');
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', tree]);
    r.tree = () => tree;
    assert.equal(await gitCommonDir(r.f.fs, tree), await gitCommonDir(r.f.fs, repo));
    assert.equal(await gitCommonDir(r.f.fs, path.join(repo, 'docs')), null);
    assert.equal(await sessionTree(r.f.fs, repo, path.join(tree, 'docs')), tree);
    assert.equal(await sessionTree(r.f.fs, repo, path.join(repo, 'docs')), repo);
    assert.equal(await sessionTree(r.f.fs, repo, undefined), repo);
    assert.equal(await sessionTree(r.f.fs, repo, r.f.base), repo);
    const other = path.join(repo, 'vendor');
    execFileSync('git', ['init', '-q', other]);
    assert.equal(await sessionTree(r.f.fs, repo, other), repo, 'чужой репозиторий внутри - не дерево сессии');
    for (const cap of CAPABILITIES) r.f.put(tree, cap.file, DOC);
    rmSync(path.join(r.f.passportDir(tree), 'why.md'));
    // Исход пробы только в рабочей копии и не закоммичен: worktree из коммита его не содержит.
    r.f.put(repo, 'state.json', JSON.stringify({ version: 1, probe: { at: 'x', outcomes: { why: { outcome: 'unknown', answer: '', source: '' } } } }));
    assert.equal(existsSync(path.join(r.f.passportDir(tree), 'state.json')), false);
    const id = await openFix(r);
    assert.equal((await view(r)).count, 12);
    const list = JSON.parse(await r.agent.items(id));
    assert.equal(list.tree, tree);
    assert.deepEqual(list.items.map((i: { id: string }) => i.id), ['why']);
    assert.deepEqual(list.items[0].reasons, ['файла нет', 'не знает']);
    await assert.rejects(r.agent.close(id, closeArgs(repo)), /файла нет/);
    r.f.put(tree, 'why.md', DOC);
    await r.agent.close(id, closeArgs(repo));
    assert.equal(existsSync(path.join(r.f.passportDir(tree), 'state.json')), false, 'в ветку worktree state.json не пишется');
    assert.equal((await closedOf(r, repo)).why?.hash.length !== 0, true);
    assert.equal((await loadState(r.f.fs, repo)).state.probe?.outcomes.why?.outcome, 'unknown', 'исход пробы цел');
    let now = await view(r);
    assert.equal(now.count, 12, 'файла в рабочей копии нет: хеш не сходится, окно закрытие не засчитывает');
    assert.equal(now.capabilities.find((c) => c.id === 'why')?.closed, false);
    assert.equal(await r.agent.items(id), 'Открытых пунктов нет.');
    // Слияние: файл способности появился в рабочей копии тем же содержимым.
    r.f.put(repo, 'why.md', DOC);
    now = await view(r);
    assert.equal(now.capabilities.find((c) => c.id === 'why')?.closed, true);
    assert.equal(now.count, 11, 'остальные способности без файлов - пробелы, «Почему» закрыта');
    // Правка файла в рабочей копии снимает закрытие.
    r.f.put(repo, 'why.md', `${DOC} правка`);
    assert.equal((await capOf(r, 'why'))?.closed, false);
  });

  it('дерево сессии - связанное worktree вне репозиториев проекта: пункты проверяются в нём', async () => {
    await using r = await rig();
    const repo = r.dirs[0] as string;
    const tree = path.join(r.f.base, 'outside-wt');
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', tree]);
    r.tree = () => tree;
    for (const cap of CAPABILITIES) r.f.put(tree, cap.file, DOC);
    rmSync(path.join(r.f.passportDir(tree), 'why.md'));
    const id = await openFix(r);
    const list = JSON.parse(await r.agent.items(id));
    assert.equal(list.tree, tree);
    assert.deepEqual(list.items.map((i: { id: string }) => i.id), ['why']);
  });

  it('«Не нужно» из рабочей копии действует и для дерева сессии', async () => {
    await using r = await rig();
    const repo = r.dirs[0] as string;
    const tree = path.join(repo, '.claude', 'worktrees', 'wt');
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', tree]);
    r.tree = () => tree;
    await r.service.act('p', { op: 'notNeeded', capability: 'why' });
    const id = await openFix(r);
    const ids = JSON.parse(await r.agent.items(id)).items.map((i: { id: string }) => i.id);
    assert.ok(!ids.includes('why') && ids.includes('behavior'));
    await assert.rejects(r.agent.close(id, closeArgs(repo)), /Не нужно/);
  });

  it('одна сессия настройки на проект: повторное нажатие переходит на неё; после выхода открывается новая', async () => {
    await using r = await rig();
    assert.equal((await r.agent.status('p')).fixSession, null);
    const first = await openFix(r, 'why');
    assert.equal((await r.agent.status('p')).fixSession, first);
    assert.equal(r.agent.isFix(first), true);
    assert.equal(await openFix(r, 'architecture'), first);
    assert.deepEqual([r.launched.length, r.revealed], [1, [first]]);
    r.events.length = 0;
    r.agent.sessionEnded(first);
    assert.deepEqual(r.events, ['p']);
    assert.equal(r.agent.isFix(first), false);
    assert.equal((await r.agent.status('p')).fixSession, null);
    await assert.rejects(r.agent.items(first), /не ведёт настройку/);
    await assert.rejects(r.agent.close(first, closeArgs(r.dirs[0] as string)), /не ведёт настройку/);
    const second = await openFix(r, 'architecture');
    assert.equal((await r.agent.status('p')).fixSession, second);
    assert.notEqual(second, first);
  });

  it('вкладки уже нет при устаревшей записи - открывается новая', async () => {
    await using r = await rig();
    const first = await openFix(r);
    r.dead.add(first);
    const second = await openFix(r);
    assert.notEqual(second, first);
    assert.equal(r.launched.length, 2);
  });

  it('два быстрых запроса открывают одну сессию', async () => {
    await using r = await rig();
    const [a, b] = await Promise.all([openFix(r, 'why'), openFix(r, 'architecture')]);
    assert.equal(a, b);
    assert.equal(r.launched.length, 1, 'вторая сессия не создана');
  });

  it('состояние прежнего формата читается: закрытий нет; закрытие с неизвестным id или без хеша отбрасывается', () => {
    const old = parseState('{"version":1,"probe":null,"approxConfirmed":{},"notNeeded":["why"]}');
    assert.ok(typeof old === 'object');
    assert.deepEqual(old.closed, {});
    assert.deepEqual(old.notNeeded, ['why']);
    const mixed = parseState(JSON.stringify({ closed: { why: { hash: 'h', answer: 'a', source: 's', at: 't' }, nope: { hash: 'h' }, done: { hash: 5 }, upkeep: 'x' } }));
    assert.ok(typeof mixed === 'object');
    assert.deepEqual(mixed.closed, { why: { hash: 'h', answer: 'a', source: 's', at: 't' } });
  });
});
