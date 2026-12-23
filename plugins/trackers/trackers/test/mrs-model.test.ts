import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createLimiter, runLimited } from '../mrs-limiter.ts';
import {
  approvalsText,
  filterMrs,
  githubApprovals,
  githubCommented,
  githubPipeline,
  gitlabOpenThreads,
  gitlabPipeline,
  mrKey,
  mrPrompt,
  mrUrl,
  parseMr,
  refOfMrUrl,
  toMr,
  validateMrDetailsArgs,
  validateMrListArgs,
  validateMrStart,
  type ParsedMr,
} from '../mrs-model.ts';
import { taskKey } from '../refs.ts';

// Чистая часть MR: перенос первой половины test/mrs.test.ts ai-cyborg (разбор, сводки, фильтры, ключи, проверка аргументов, пул задач) с теми же утверждениями.
// Меняются путь импорта и способ доступа; утверждения те же. Исключение - `claudeArgs` (аргументы запуска claude: тест уехал к плагину `sessions`, args.test.ts) и «задача - прежний путь»
// (старт по задаче - часть M-13: здесь validateMrStart отвечает null на `{ task }` без `mr`).

const gh = { kind: 'github' as const, host: 'github.com', path: 'o/r', repos: ['/w/a'] };
const gl = { kind: 'gitlab' as const, host: 'git.corp', path: 'g/s/p', repos: ['/w/a'] };
const ghRaw = (n: number, over = {}) => ({
  number: n, title: `T${n}`, draft: false, created_at: '2026-01-01T00:00:00Z', updated_at: `2026-02-0${n}T00:00:00Z`, user: 'Alice',
  head_ref: 'feat', head_label: 'alice:feat', head_repo: 'o/r', head_sha: 'a'.repeat(40), base_ref: 'main', assignees: [], reviewers: [], ...over,
});

describe('FR-2002 toMr', () => {
  it('PR из своей ветки: ветка без владельца; из форка и из удалённого форка - head.label', () => {
    assert.equal(toMr(gh, ghRaw(1), undefined)!.sourceBranch, 'feat');
    assert.equal(toMr(gh, ghRaw(1, { head_repo: 'Alice/R' }), undefined)!.sourceBranch, 'alice:feat');
    assert.equal(toMr(gh, ghRaw(1, { head_repo: null }), undefined)!.sourceBranch, 'alice:feat');
    assert.equal(toMr(gh, ghRaw(1, { head_repo: 'O/R' }), undefined)!.sourceBranch, 'feat');
  });
  it('черновик, автор, цель, URL, ключ; конвейер и апрувы не получены', () => {
    const mr = toMr(gh, ghRaw(3, { draft: true }), undefined)!;
    assert.equal(mr.draft, true);
    assert.equal(mr.author, 'Alice');
    assert.equal(mr.targetBranch, 'main');
    assert.equal(mr.url, 'https://github.com/o/r/pull/3');
    assert.equal(mr.key, 'github:github.com/o/r!3');
    assert.equal(mr.pipeline, null);
    assert.equal(mr.approvals, null);
  });
  it('GitLab: iid, author.username, source_branch -> target_branch', () => {
    const mr = toMr(gl, { iid: 7, title: 'x', draft: true, author: { username: 'bob' }, source_branch: 's', target_branch: 't', state: 'opened' }, 'BOB')!;
    assert.deepEqual([mr.number, mr.author, mr.sourceBranch, mr.targetBranch, mr.own, mr.state], [7, 'bob', 's', 't', true, 'open']);
  });
  it('номер не целое >= 1 - запись отбрасывается; без названия и автора строка не падает', () => {
    for (const n of [0, 1.5, '3', null]) assert.equal(toMr(gh, ghRaw(1, { number: n }), undefined), null);
    assert.equal(toMr(gl, { iid: -1 }, undefined), null);
    const bare = toMr(gh, { number: 2 }, undefined)!;
    assert.deepEqual([bare.title, bare.author], ['', '']);
  });
  it('FR-2010 own: сравнение без учёта регистра; логин неизвестен - чужой', () => {
    assert.equal(toMr(gh, ghRaw(1), 'alice')!.own, true);
    assert.equal(toMr(gh, ghRaw(1), 'bob')!.own, false);
    assert.equal(toMr(gh, ghRaw(1), undefined)!.own, false);
  });
  it('состояния одиночного запроса: влит, закрыт, locked', () => {
    assert.equal(toMr(gh, ghRaw(1, { state: 'closed', merged: true }), undefined)!.state, 'merged');
    assert.equal(toMr(gh, ghRaw(1, { state: 'closed', merged: false }), undefined)!.state, 'closed');
    assert.equal(toMr(gl, { iid: 1, state: 'merged' }, undefined)!.state, 'merged');
    assert.equal(toMr(gl, { iid: 1, state: 'locked' }, undefined)!.state, 'closed');
  });
});

describe('FR-2003 сводки', () => {
  it('githubPipeline: приоритеты', () => {
    const run = (status: string, conclusion: string | null = null) => ({ status, conclusion });
    assert.equal(githubPipeline([run('completed', 'success'), run('completed', 'failure')], null), 'упал');
    assert.equal(githubPipeline([run('completed', 'success'), run('in_progress')], null), 'идёт');
    assert.equal(githubPipeline([run('completed', 'success'), run('queued')], null), 'ожидает');
    assert.equal(githubPipeline([run('completed', 'cancelled')], null), 'отменён');
    assert.equal(githubPipeline([run('completed', 'success'), run('completed', 'skipped')], null), 'успешен');
    assert.equal(githubPipeline([run('completed', 'success')], { state: 'failure', total_count: 1 }), 'упал');
    assert.equal(githubPipeline([run('completed', 'success')], { state: 'pending', total_count: 1 }), 'ожидает');
    assert.equal(githubPipeline([], { state: 'success', total_count: 2 }), 'успешен');
  });
  it('githubPipeline: без check runs и статусов - «нет пайплайна», pending при total_count=0 не считается', () => {
    assert.equal(githubPipeline([], null), 'нет пайплайна');
    assert.equal(githubPipeline([], { state: 'pending', total_count: 0 }), 'нет пайплайна');
  });
  it('gitlabPipeline', () => {
    assert.deepEqual(['success', 'failed', 'running', 'pending', 'canceled', 'manual'].map(gitlabPipeline), ['успешен', 'упал', 'идёт', 'ожидает', 'отменён', 'manual']);
    assert.equal(gitlabPipeline(null), 'нет пайплайна');
  });
  it('approvalsText: «N из M» только при обязательных', () => {
    assert.equal(approvalsText(1, 2), 'апрувов: 1 из 2');
    assert.equal(approvalsText(1, 0), 'апрувов: 1');
    assert.equal(approvalsText(0), 'апрувов: 0');
  });
  it('githubApprovals: решает последнее значимое ревью логина', () => {
    const r = (login: string, state: string) => ({ login, state });
    assert.equal(githubApprovals([r('alice', 'APPROVED'), r('alice', 'COMMENTED')]), 1);
    assert.equal(githubApprovals([r('alice', 'APPROVED'), r('alice', 'CHANGES_REQUESTED')]), 0);
    assert.equal(githubApprovals([r('alice', 'APPROVED'), r('Alice', 'DISMISSED')]), 0);
    assert.equal(githubApprovals([r('alice', 'APPROVED'), r('bob', 'APPROVED'), r('bob', 'PENDING')]), 2);
  });
});

describe('FR-2010 замечания MR', () => {
  it('githubCommented: замечание или просьба изменений не автора; апрув и свои отзывы - нет', () => {
    const r = (login: string, state: string) => ({ login, state });
    assert.equal(githubCommented([r('bob', 'APPROVED'), r('Me', 'COMMENTED')], 'me'), false);
    assert.equal(githubCommented([r('bob', 'COMMENTED')], 'me'), true);
    assert.equal(githubCommented([r('bob', 'CHANGES_REQUESTED')], 'me'), true);
  });
  it('gitlabOpenThreads: только нерешённый тред с возможностью решения', () => {
    assert.equal(gitlabOpenThreads([{ resolvable: false, resolved: false }, { resolvable: true, resolved: true }]), false);
    assert.equal(gitlabOpenThreads([{ resolvable: true, resolved: true }, { resolvable: true, resolved: false }]), true);
    assert.equal(gitlabOpenThreads(null), false);
  });
  it('parseMr: у GitLab без заметок замечаний нет, с заметками решают треды; у GitHub в списке не известен', () => {
    const raw = (notes: unknown) => ({ iid: 1, title: 't', author: { username: 'me' }, user_notes_count: notes });
    assert.equal(parseMr(gl, raw(0), 'me')!.mr.comments, false);
    assert.equal(parseMr(gl, raw(3), 'me')!.mr.comments, null);
    assert.equal(parseMr(gl, raw(undefined), 'me')!.mr.comments, null);
    assert.equal(parseMr(gh, ghRaw(1), 'me')!.mr.comments, null);
  });
});

describe('FR-2005 filterMrs', () => {
  const item = (n: number, assignees: string[], reviewers: string[], user = 'other'): ParsedMr => parseMr(gh, ghRaw(n, { assignees, reviewers, user }), undefined)!;
  const items = [item(1, ['mmx'], []), item(2, [], ['MMX']), item(3, [], [], 'Mmx')];
  it('каждое значение даёт свой набор; регистр не важен', () => {
    assert.deepEqual(filterMrs(items, 'all', 'x').map((i) => i.mr.number), [1, 2, 3]);
    assert.deepEqual(filterMrs(items, 'assigned', 'MMX').map((i) => i.mr.number), [1]);
    assert.deepEqual(filterMrs(items, 'review', 'mmx').map((i) => i.mr.number), [2]);
    assert.deepEqual(filterMrs(items, 'author', 'mmx').map((i) => i.mr.number), [3]);
  });
  it('без логина фильтр не подменяется полной выборкой', () => {
    assert.deepEqual(filterMrs(items, 'assigned', undefined), []);
  });
});

describe('FR-2011 ключи, URL и сообщения', () => {
  const ref = { kind: 'github' as const, host: 'github.com', path: 'O/r', number: 5 };
  const lab = { kind: 'gitlab' as const, host: 'git.corp', path: 'g/sub/p', number: 3 };
  it('mrUrl: канонические адреса, вложенные группы сохраняются', () => {
    assert.equal(mrUrl(ref), 'https://github.com/O/r/pull/5');
    assert.equal(mrUrl(lab), 'https://git.corp/g/sub/p/-/merge_requests/3');
  });
  it('mrKey не совпадает с taskKey того же номера', () => {
    assert.equal(mrKey(ref), 'github:github.com/o/r!5');
    assert.notEqual(mrKey(ref), taskKey(ref));
  });
  it('mrPrompt: ревью - slash-команда со ссылкой после review; доработка - точный текст; CI - точный текст', () => {
    assert.equal(mrPrompt(lab, 'review'), '/dex-auto:auto review https://git.corp/g/sub/p/-/merge_requests/3');
    assert.equal(
      mrPrompt(ref, 'rework'),
      'Разбери замечания к MR https://github.com/O/r/pull/5: переключись на его ветку и доработай её по замечаниям ревью.',
    );
    assert.equal(
      mrPrompt(ref, 'ci'),
      'Пайплайн MR https://github.com/O/r/pull/5 упал: найди причину в логах упавших заданий, переключись на ветку MR и исправь её.',
    );
  });
});

describe('FR-2016 validateMrListArgs', () => {
  const ref = { kind: 'github', host: 'github.com', path: 'o/r', number: 5 };
  it('принимает корректные аргументы', () => {
    assert.ok(validateMrListArgs('p', 'review', [ref], false));
    assert.ok(validateMrListArgs('p', 'all', Array(200).fill(ref), true));
  });
  it('recheck - только boolean', () => {
    for (const bad of [undefined, 'x', 1, null]) assert.equal(validateMrListArgs('p', 'all', [], bad), null);
  });
  it('номер выборки деталей: целое больше нуля', () => {
    assert.equal(validateMrDetailsArgs(1), 1);
    for (const bad of [0, -1, 1.5, '1', NaN, 2 ** 53, null, undefined]) assert.equal(validateMrDetailsArgs(bad), null);
  });
  it('отвергает фильтр вне трёх значений, не массив, больше 200, плохие ссылки', () => {
    assert.equal(validateMrListArgs('p', 'mine', [], false), null);
    assert.equal(validateMrListArgs('p', true, [], false), null);
    assert.equal(validateMrListArgs(1, 'all', [], false), null);
    assert.equal(validateMrListArgs('p', 'all', 'x', false), null);
    assert.equal(validateMrListArgs('p', 'all', Array(201).fill(ref), false), null);
    for (const bad of [{ ...ref, number: 0 }, { ...ref, number: 2 ** 31 + 1 }, { ...ref, number: 1.5 }, { ...ref, path: 'o/..' }, { ...ref, host: 'evil.com' }]) {
      assert.equal(validateMrListArgs('p', 'all', [bad], false), null);
    }
  });

  it('намерение ci: промпт про упавший пайплайн с адресом MR; прочие намерения прежние', () => {
    const ref = { kind: 'github' as const, host: 'github.com', path: 'o/a', number: 7 };
    assert.equal(mrPrompt(ref, 'ci'), 'Пайплайн MR https://github.com/o/a/pull/7 упал: найди причину в логах упавших заданий, переключись на ветку MR и исправь её.');
    const start = validateMrStart({ mr: ref, intent: 'ci' });
    assert.equal(start && mrPrompt(start.mr, start.intent), mrPrompt(ref, 'ci'));
    assert.equal(validateMrStart({ mr: ref, intent: 'deploy' }), null);
    assert.match(mrPrompt(ref, 'review'), /^\/dex-auto:auto review /);
  });
});

describe('FR-2011 validateMrStart (validateSessionStart ai-cyborg, ветка MR)', () => {
  const ref = { kind: 'github', host: 'github.com', path: 'o/r', number: 5 };
  it('MR: ссылка и намерение; лишние поля (название) игнорируются и в промпт не попадают', () => {
    const start = validateMrStart({ mr: { ...ref, title: 'ХИТРОЕ НАЗВАНИЕ' }, intent: 'review', title: 'ещё' });
    assert.ok(start);
    assert.equal(mrPrompt(start.mr, start.intent), '/dex-auto:auto review https://github.com/o/r/pull/5');
  });
  it('задача без mr - не старт MR (старт по задаче - часть M-13)', () => {
    assert.equal(validateMrStart({ task: ref }), null);
  });
  it('отвергает намерение вне трёх, плохую ссылку, пустой и двойной старт', () => {
    assert.equal(validateMrStart({ mr: ref, intent: 'merge' }), null);
    assert.equal(validateMrStart({ mr: ref }), null);
    assert.equal(validateMrStart({ mr: { ...ref, number: 0 }, intent: 'review' }), null);
    assert.equal(validateMrStart({ task: ref, mr: ref, intent: 'review' }), null);
    assert.equal(validateMrStart({}), null);
    assert.equal(validateMrStart('x'), null);
    assert.equal(validateMrStart(ref), null);
  });
  it('все три намерения принимаются', () => {
    for (const intent of ['review', 'rework', 'ci']) assert.equal(validateMrStart({ mr: ref, intent })?.intent, intent);
  });
});

describe('NFR-2001 runLimited', () => {
  it('не больше limit одновременно, порядок результатов сохраняется', async () => {
    let running = 0;
    let peak = 0;
    const tasks = Array.from({ length: 20 }, (_, i) => async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, (20 - i) % 4));
      running--;
      return i;
    });
    assert.deepEqual(await runLimited(tasks, 6), Array.from({ length: 20 }, (_, i) => i));
    assert.ok(peak <= 6 && peak > 1);
  });
  it('createLimiter: общий предел на все вызовы, результаты возвращаются, отказ слот освобождает', async () => {
    const limit = createLimiter(2);
    let running = 0;
    let peak = 0;
    const task = (i: number) => async () => {
      peak = Math.max(peak, ++running);
      await new Promise((r) => setTimeout(r, 1));
      running--;
      if (i === 3) throw new Error('x');
      return i;
    };
    const res = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => limit(task(i))));
    assert.equal(peak, 2);
    assert.deepEqual(res.map((r) => (r.status === 'fulfilled' ? r.value : 'err')), [0, 1, 2, 'err', 4, 5, 6, 7]);
  });
  it('пустой список - пул не стартует', async () => {
    assert.deepEqual(await runLimited([], 6), []);
  });
});

describe('FR-2014 refOfMrUrl: ссылка из адреса в метке сессии', () => {
  it('адрес MR из mrUrl разбирается обратно в ту же ссылку, регистр пути сохраняется', () => {
    const refs = [
      { kind: 'github' as const, host: 'github.com', path: 'O/r', number: 5 },
      { kind: 'gitlab' as const, host: 'git.corp', path: 'g/sub/p', number: 3 },
    ];
    for (const ref of refs) assert.deepEqual(refOfMrUrl(mrUrl(ref)), ref);
  });
  it('чужой адрес, задача, лишний хвост и негодный путь - null', () => {
    for (const url of ['https://github.com/o/r/issues/5', 'http://github.com/o/r/pull/5', 'https://github.com/o/r/pull/5/files', 'https://git.corp/g/p/-/merge_requests/0', 'https://git.corp/../p/-/merge_requests/1', 'мусор'])
      assert.equal(refOfMrUrl(url), null, url);
  });
});
