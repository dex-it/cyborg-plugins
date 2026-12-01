import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ago, buildCard, cardText, indicatorOf, issueDetailView, levelOfProject, type Card, type IssueRow, type MrRow, type MrSection } from '../status-card.ts';
import type { JiraDetails } from '../status-input.ts';
import { issue, jiraOf, listOf, mr, project, snapshot } from './status-kit.ts';

const NOW = Date.parse('2026-12-01T12:00:00Z');
const none = (_key: string): boolean => false;
const card = (over: Parameters<typeof snapshot>[0], p = project(), hasSession = none): Card => buildCard({ project: p, data: snapshot({ at: NOW, ...over }), loading: false, now: NOW, hasSession });
const mrSection = (c: Card, id: 'mine' | 'review'): MrSection => c.sections.find((s): s is MrSection => s.kind === 'mrs' && s.id === id) as MrSection;

describe('Статус: индикатор (FR-11002, FR-11004)', () => {
  it('у проекта без источников кнопки нет', () => {
    assert.equal(indicatorOf(null, null).visible, false);
    assert.equal(indicatorOf(project({ trackers: { github: false, gitlab: false }, jira: { enabled: false } }), snapshot()).visible, false);
    assert.equal(indicatorOf(project({ trackers: { github: false, gitlab: false }, jira: { enabled: true } }), null).visible, true);
  });

  it('индикатор показывает худшее состояние: упавший пайплайн сильнее замечаний и ревью, счётчик - число записей', () => {
    const data = snapshot({ mine: listOf([mr({ pipeline: 'упал', comments: true }), mr({ comments: true })]), review: listOf([mr({ own: false })]) });
    const i = indicatorOf(project(), data);
    assert.equal(i.level, 'bad');
    assert.equal(i.count, 3);
    assert.equal(i.title, 'Статус: Есть упавший пайплайн (3)');
  });

  it('данных ещё нет - серый, счётчика нет', () => {
    const i = indicatorOf(project(), null);
    assert.deepEqual([i.level, i.count, i.title], ['unknown', 0, 'Статус: Статус не получен']);
  });

  it('счётчик от 100 - «99+»', () => {
    const many = Array.from({ length: 100 }, () => mr({ comments: true }));
    const i = indicatorOf(project(), snapshot({ mine: listOf(many) }));
    assert.deepEqual([i.count, i.countText], [100, '99+']);
  });

  it('проект только с Jira: список получен - зелёный, ошибка - серый; задачи уровень не поднимают', () => {
    const p = project({ trackers: { github: false, gitlab: false } });
    assert.equal(levelOfProject(p, snapshot({ jira: jiraOf([issue('A-1', { category: 'indeterminate' })]) })), 'ok');
    assert.equal(levelOfProject(p, snapshot({ jira: jiraOf([], { error: 'вход не принят' }) })), 'unknown');
    assert.equal(indicatorOf(p, snapshot({ jira: jiraOf([issue('A-1')]) })).count, 0);
  });
});

describe('Статус: карточка (FR-11002, FR-11007, FR-11009)', () => {
  it('разделы MR: записи с причиной первыми, у своего MR причины - кнопки, упавший пайплайн не повторяется причиной', () => {
    const quiet = mr();
    const failed = mr({ pipeline: 'упал', comments: true });
    const c = card({ mine: listOf([quiet, failed]), review: listOf([]) });
    const section = mrSection(c, 'mine');
    assert.equal(section.title, 'Мои MR/PR: 2');
    assert.deepEqual(section.rows.map((r: MrRow) => r.key), [failed.key, quiet.key]);
    const first = section.rows[0] as MrRow;
    assert.deepEqual(first.reasons, ['есть замечания']);
    assert.equal(first.attention, true);
    assert.deepEqual(first.actions.map((a) => `${a.label}/${a.intent}${a.primary ? '*' : ''}`), ['Разобрать пайплайн/ci*', 'Доработать/rework']);
    assert.deepEqual((section.rows[1] as MrRow).actions, []);
    assert.equal(c.summary, 'Есть упавший пайплайн · требует внимания: 1');
  });

  it('«Ждут моего ревью»: открытые чужие; закрытые и свои в разделе «Мои» не показываются как закрытые', () => {
    const waiting = mr({ own: false });
    const c = card({ mine: listOf([mr({ state: 'merged' })]), review: listOf([waiting, mr({ own: false, state: 'closed' }), mr({ own: true })]) });
    assert.equal(mrSection(c, 'mine').title, 'Мои MR/PR: 0');
    assert.equal(mrSection(c, 'mine').empty, 'У вас нет открытых MR/PR.');
    assert.deepEqual(mrSection(c, 'review').rows.map((r) => r.key), [waiting.key]);
    assert.deepEqual((mrSection(c, 'review').rows[0] as MrRow).actions, [{ label: 'Ревью', intent: 'review', primary: true }]);
  });

  it('есть сессия по MR - одна кнопка «К сессии»', () => {
    const failed = mr({ pipeline: 'упал', comments: true });
    const c = card({ mine: listOf([failed]), review: listOf([]) }, project(), (key) => key === failed.key);
    assert.deepEqual((mrSection(c, 'mine').rows[0] as MrRow).actions, [{ label: 'К сессии', intent: 'rework', primary: false }]);
  });

  it('раздел источника, который не ответил, не показывается; причина названа, остальное видно', () => {
    const c = card({ mine: listOf([], { sources: [{ kind: 'github', host: '', path: 'acme/demo', error: 'вход gh не выполнен' }] }), review: null, jira: jiraOf([issue('A-1')]) });
    assert.deepEqual(c.sections.map((s) => s.kind === 'jira' ? 'jira' : s.id), ['jira']);
    assert.deepEqual(c.notes, [{ text: 'GitHub acme/demo: вход gh не выполнен', error: true }]);
    assert.equal(c.level, 'unknown');
  });

  it('ни ошибки, ни данных - карточка называет отсутствие remote', () => {
    const c = card({ mine: listOf([], { sources: [] }), review: listOf([], { sources: [] }) }, project({ jira: { enabled: false } }));
    assert.equal(c.notes.length, 1);
    assert.match(c.notes[0]?.text ?? '', /нет remote GitHub или GitLab/);
    assert.equal(c.sections.length, 0);
  });

  it('проект без источников - пояснение, данных ещё нет - «Загрузка…»', () => {
    const c = buildCard({ project: project({ trackers: { github: false, gitlab: false }, jira: { enabled: false } }), data: null, loading: false, now: NOW, hasSession: none });
    assert.match(c.notes[0]?.text ?? '', /нет источников/);
    const loading = buildCard({ project: project(), data: null, loading: true, now: NOW, hasSession: none });
    assert.deepEqual([loading.pending, loading.loading], [true, true]);
    assert.match(cardText(loading), /Smoke\s+Обновляется… Загрузка…/);
  });

  it('Jira: группы «В работе» и «Остальные», связанные MR с пайплайном, предел «+», без задач - сообщение', () => {
    const a = mr({ title: 'DEX-1 выгрузка', pipeline: 'упал' });
    const c = card({ mine: listOf([a]), review: listOf([]), jira: jiraOf([issue('DEX-1', { category: 'indeterminate', priority: 'High' }), issue('DEX-2')], { truncated: true }) });
    const jira = c.sections[0];
    assert.ok(jira?.kind === 'jira');
    assert.equal(jira.title, 'Jira · на мне: 2+');
    assert.deepEqual(jira.groups.map((g) => [g.id, g.issues.map((i: IssueRow) => i.key)]), [['progress', ['DEX-1']], ['rest', ['DEX-2']]]);
    assert.deepEqual(jira.groups[0]?.issues[0]?.mrs.map((m) => [m.label, m.tone]), [[`#${a.number} ✕`, 'bad']]);
    const empty = card({ jira: jiraOf([]) }, project({ trackers: { github: false, gitlab: false } }));
    assert.equal((empty.sections[0] as { empty: string }).empty, 'Открытых задач на вас нет.');
  });

  it('Jira: ошибка источника, неполный список по проектам, ожидание', () => {
    const failed = card({ jira: jiraOf([], { error: 'вход не принят' }) }, project({ trackers: { github: false, gitlab: false } }));
    assert.deepEqual([(failed.sections[0] as { title: string }).title, (failed.sections[0] as { error: string }).error], ['Jira', 'вход не принят']);
    const partial = card({ jira: jiraOf([issue('A-1')], { notes: ['B: таймаут'] }) }, project({ trackers: { github: false, gitlab: false } }));
    assert.deepEqual((partial.sections[0] as { notes: string[] }).notes, ['Jira B: таймаут']);
    const waiting = card({ jira: null }, project({ trackers: { github: false, gitlab: false } }));
    assert.equal((waiting.sections[0] as { pending: boolean }).pending, true);
  });

  it('«Начать»: у проекта без репозиториев недоступна с причиной, при открытой сессии - «К сессии»', () => {
    const p = project({ repos: [], trackers: { github: false, gitlab: false } });
    const row = (c: Card): IssueRow => (c.sections[0] as { groups: { issues: IssueRow[] }[] }).groups[0]?.issues[0] as IssueRow;
    const blocked = row(card({ jira: jiraOf([issue('A-1')]) }, p));
    assert.match(blocked.startBlocked, /добавьте репозиторий/);
    const withSession = row(card({ jira: jiraOf([issue('A-1')]) }, p, (key) => key === 'jira:A-1'));
    assert.deepEqual([withSession.session, withSession.startBlocked], [true, '']);
  });

  it('карточка переживает structuredClone и умещается в сообщение канала (64 КиБ) на пределе выборок', () => {
    const mrs = Array.from({ length: 200 }, () => mr({ title: 'Длинное название изменения '.repeat(4), comments: true, pipeline: 'упал' }));
    const issues = Array.from({ length: 50 }, (_, i) => issue(`DEX-${i}`, { summary: 'Название задачи '.repeat(6), category: 'indeterminate', priority: 'High', updated: '2026-11-30T10:00:00.000+0300' }));
    const c = card({ mine: listOf(mrs), review: listOf(mrs.map((m) => ({ ...m, own: false, key: `r${m.key}` }))), jira: jiraOf(issues) });
    assert.deepEqual(structuredClone(c), c);
    assert.ok(JSON.stringify(c).length < 64 * 1024, `размер ${JSON.stringify(c).length}`);
    const section = mrSection(c, 'mine');
    assert.deepEqual([section.title, section.rows.length, section.more], ['Мои MR/PR: 200', 40, 160]);
  });
});

describe('Статус: детали задачи Jira (FR-11006)', () => {
  const details: JiraDetails = { issue: issue('SMK-1', { type: 'Bug', status: 'In Progress', description: 'Описание из Jira', labels: ['a', 'b'], reporter: 'Автор' }), comments: [{ author: 'Коллега', created: '', text: 'Комментарий из Jira' }], total: 4 };

  it('факты, описание и последние комментарии', () => {
    const view = issueDetailView(details, NOW);
    assert.deepEqual(view.facts, ['Тип: Bug', 'Статус: In Progress', 'Исполнитель: не назначен', 'Автор: Автор', 'Метки: a, b']);
    assert.equal(view.commentsTitle, 'Комментарии (последние 1 из 4)');
    assert.deepEqual(view.comments, [{ head: 'Коллега', text: 'Комментарий из Jira' }]);
  });

  it('пустое описание и нет комментариев', () => {
    const view = issueDetailView({ issue: issue('A-1'), comments: [], total: 0 }, NOW);
    assert.equal(view.description, 'Описания нет.');
    assert.equal(view.commentsTitle, '');
  });
});

describe('Статус: давность', () => {
  it('минуты, часы, дни, старше недели - дата', () => {
    assert.equal(ago(NOW, NOW), 'только что');
    assert.equal(ago(NOW - 5 * 60_000, NOW), '5 мин');
    assert.equal(ago(NOW - 3 * 3_600_000, NOW), '3 ч');
    assert.equal(ago(NOW - 2 * 86_400_000, NOW), '2 дн');
    assert.equal(ago(Date.parse('2026-10-26T12:00:00Z'), NOW), '26.10.2026');
  });
});

describe('Статус: эталон S8 (карточка «Статус», test/parity/S08-status-card.json ai-cyborg)', () => {
  // Проба «карточка» записи S08: тот же проект (gh без входа, одна задача SMK-1 в работе, раскрытые детали); заголовок раздела в записи набран заглавными - это CSS окна, не текст.
  const probe = 'Smoke обновлено только что Обновить Статус не получен GitHub acme/demo: You are not logged in to any GitHub hosts. JIRA · НА МНЕ: 1 В работе SMK-1 Задача из Jira In Progress High обновлена 26.10.2026 Начать Тип: Bug Статус: In Progress Исполнитель: не назначен Описание из Jira Комментарии (последние 1 из 1) Коллега Комментарий из Jira Открыть в Jira';
  const notLoggedIn = 'You are not logged in to any GitHub hosts.';

  it('карточка совпадает с записью эталона', () => {
    const failed = (): ReturnType<typeof listOf> => listOf([], { sources: [{ kind: 'github', host: '', path: 'acme/demo', error: notLoggedIn }] });
    const smk = issue('SMK-1', { summary: 'Задача из Jira', status: 'In Progress', category: 'indeterminate', priority: 'High', updated: '2026-10-26T12:00:00.000+0000' });
    const c = card({ mine: failed(), review: failed(), jira: jiraOf([smk]) });
    const details = new Map([['SMK-1', issueDetailView({ issue: issue('SMK-1', { key: 'SMK-1', status: 'In Progress', type: 'Bug', description: 'Описание из Jira' }), comments: [{ author: 'Коллега', created: '', text: 'Комментарий из Jira' }], total: 1 }, NOW)]]);
    assert.equal(cardText(c, details), probe.replace('JIRA · НА МНЕ: 1', 'Jira · на мне: 1'));
  });

  it('после «Начать» кнопка задачи - «К сессии» (запись: повторное нажатие возвращает к сессии)', () => {
    const smk = issue('SMK-1', { category: 'indeterminate' });
    const c = card({ jira: jiraOf([smk]) }, project({ trackers: { github: false, gitlab: false } }), (key) => key === 'jira:SMK-1');
    assert.match(cardText(c), /К сессии/);
    assert.doesNotMatch(cardText(c), /Начать/);
  });
});
