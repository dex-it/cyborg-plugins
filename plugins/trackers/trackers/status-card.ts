import { hasCodeHost, hasStatusSources, type JiraDetails, type JiraIssue, type Mr, type MrIntent, type Snapshot, type StatusProject } from './status-input.ts';
import {
  ATTENTION_TEXT, attentionOf, byAttention, groupIssues, jiraOnlyLevel, levelOf, LEVEL_TEXT, mrActions, mrsOfIssue, pipelineTone, reviewQueue, usable,
  type Attention, type Level, type PipelineTone,
} from './status-model.ts';

// Модель карточки «Статус» без DOM (FR-11002, FR-11004, FR-11005, FR-11007, FR-11009): из одного снимка данных строит и индикатор полосы сессий, и карточку.
// Результат - простые данные (переживают structuredClone): главная часть плагина шлёт их видам каналом, вид только рисует через textContent.
// Перенос src/renderer/status.ts ai-cyborg: правила - status-model.ts, здесь сборка строк.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Давность: «только что», «5 мин», «3 ч», «2 дн», старше недели - дата (src/renderer/ago.ts ai-cyborg). */
export function ago(time: number, now: number): string {
  const delta = Math.max(0, now - time);
  if (delta < MINUTE) return 'только что';
  if (delta < HOUR) return `${Math.floor(delta / MINUTE)} мин`;
  if (delta < DAY) return `${Math.floor(delta / HOUR)} ч`;
  if (delta < 7 * DAY) return `${Math.floor(delta / DAY)} дн`;
  return new Date(time).toLocaleDateString('ru-RU');
}

/** Время из jira-cli (`+0300` без двоеточия) в миллисекунды; не разобралось - 0. После слияния M-15 заменяется импортом `timeOf` из jira-keys.ts. */
export function timeOf(value: string): number {
  const ms = Date.parse(value.replace(/([+-]\d\d)(\d\d)$/, '$1:$2'));
  return Number.isNaN(ms) ? 0 : ms;
}

/** Записей MR в разделе: сообщение канала виду не больше 64 КиБ, а выборка GitHub отдаёт до 200 MR (MAX_DETAILED ai-cyborg); с причиной внимания идут первыми, поэтому отсекается спокойный хвост. */
export const MAX_MR_ROWS = 40;

export const mrNumber = (kind: Mr['kind'], number: number): string => `${kind === 'github' ? '#' : '!'}${number}`;

/** Индикатор в полосе сессий: цвет, счётчик и подсказка (FR-11004); без источников кнопки нет. */
export interface Indicator {
  /** false - у проекта нет источников, кнопки нет. */
  visible: boolean;
  level: Level;
  /** Число записей, требующих внимания; 0 - счётчик скрыт. */
  count: number;
  /** «99+» от 100. */
  countText: string;
  title: string;
}

export interface MrChip {
  label: string;
  tone: PipelineTone;
  title: string;
}

export interface IssueRow {
  key: string;
  summary: string;
  status: string;
  inProgress: boolean;
  priority: string;
  mrs: MrChip[];
  /** «обновлена 5 мин»; пусто - время не разобрано. */
  when: string;
  /** Есть открытая сессия по задаче: кнопка «К сессии». */
  session: boolean;
  /** Начать нельзя: подсказка называет причину. */
  startBlocked: string;
}

export interface IssueGroupView {
  id: 'progress' | 'rest';
  title: string;
  issues: IssueRow[];
}

export interface JiraSection {
  kind: 'jira';
  title: string;
  /** Загрузка (результата ещё нет). */
  pending: boolean;
  error: string;
  empty: string;
  groups: IssueGroupView[];
  /** Проекты, по которым запрос не удался, когда по другим удался. */
  notes: string[];
}

export interface ActionView {
  label: string;
  intent: MrIntent;
  primary: boolean;
}

export interface MrRow {
  key: string;
  number: string;
  title: string;
  pipeline: { text: string; tone: PipelineTone };
  approvals: string;
  draft: boolean;
  /** Причины внимания, кроме упавшего пайплайна: он назван красной меткой пайплайна. */
  reasons: string[];
  attention: boolean;
  where: string;
  /** Что нужно для открытия в браузере (канал `mrs:open`). */
  ref: { kind: Mr['kind']; host: string; path: string; number: number };
  actions: ActionView[];
}

export interface MrSection {
  kind: 'mrs';
  id: 'mine' | 'review';
  title: string;
  empty: string;
  rows: MrRow[];
  /** Сколько записей не поместилось в карточку (`MAX_MR_ROWS`); 0 - все показаны. */
  more: number;
}

export type Section = JiraSection | MrSection;

export interface Card {
  project: string;
  level: Level;
  /** Сводка уровня: «Есть упавший пайплайн · требует внимания: 2»; у проекта без источников кода пусто. */
  summary: string;
  /** Пояснения над разделами; error - красным. */
  notes: { text: string; error: boolean }[];
  /** «обновлено 5 мин»; пусто - данных ещё нет. */
  updated: string;
  loading: boolean;
  /** Данных ещё нет: «Загрузка…». */
  pending: boolean;
  sections: Section[];
}

export interface CardInput {
  project: StatusProject | null;
  data: Snapshot | null;
  loading: boolean;
  now: number;
  /** Открыта ли сессия по ключу MR либо `jira:KEY` (кнопка ведёт к ней). */
  hasSession(key: string): boolean;
}

/** Уровень проекта: по MR, а у проекта без источников кода - по списку Jira (FR-11004). */
export function levelOfProject(project: StatusProject | null, data: Snapshot | null): Level {
  if (!data) return 'unknown';
  if (project && !hasCodeHost(project)) return jiraOnlyLevel(data.jira);
  return levelOf(usable(data.mine), usable(data.review));
}

export const attentionOfSnapshot = (data: Snapshot | null): Attention[] => (data ? attentionOf(usable(data.mine) ?? [], usable(data.review) ?? []) : []);

export function indicatorOf(project: StatusProject | null, data: Snapshot | null): Indicator {
  const visible = hasStatusSources(project);
  const level = visible ? levelOfProject(project, data) : 'unknown';
  const count = visible ? attentionOfSnapshot(data).length : 0;
  return {
    visible,
    level,
    count,
    countText: count > 99 ? '99+' : String(count),
    title: `Статус: ${LEVEL_TEXT[level]}${count ? ` (${count})` : ''}`,
  };
}

/** Ошибки источников кода: общая ошибка списка и ошибки репозиториев, без повторов. */
export function codeErrors(data: Snapshot): string[] {
  const messages = new Set<string>();
  for (const result of [data.mine, data.review]) {
    if (!result) continue;
    if (result.error) messages.add(result.error);
    for (const source of result.sources) {
      if (source.error) messages.add(`${source.kind === 'github' ? 'GitHub' : 'GitLab'}${source.path ? ` ${source.path}` : ''}: ${source.error}`);
    }
  }
  return [...messages];
}

function mrChip(mr: Mr): MrChip {
  const tone = pipelineTone(mr.pipeline);
  const glyph = tone === 'good' ? '✓' : tone === 'bad' ? '✕' : tone === 'wait' ? '…' : '–';
  return { label: `${mrNumber(mr.kind, mr.number)} ${glyph}`, tone, title: `${mrNumber(mr.kind, mr.number)} ${mr.title}\nПайплайн: ${mr.pipeline ?? '—'}` };
}

function issueRow(issue: JiraIssue, linked: Mr[], project: StatusProject, input: CardInput): IssueRow {
  const session = input.hasSession(`jira:${issue.key}`);
  const updated = timeOf(issue.updated);
  return {
    key: issue.key,
    summary: issue.summary,
    status: issue.status || '—',
    inProgress: issue.category === 'indeterminate',
    priority: issue.priority,
    mrs: linked.map(mrChip),
    when: updated ? `обновлена ${ago(updated, input.now)}` : '',
    session,
    startBlocked: !session && project.repos.length === 0 ? 'Сессии негде открыться: добавьте репозиторий в свойствах проекта' : '',
  };
}

function jiraSection(data: Snapshot, project: StatusProject, mrs: Mr[], input: CardInput): JiraSection {
  const result = data.jira;
  const ok = result && !result.error;
  return {
    kind: 'jira',
    title: ok ? `Jira · на мне: ${result.issues.length}${result.truncated ? '+' : ''}` : 'Jira',
    pending: !result,
    error: result?.error ?? '',
    empty: ok && !result.issues.length ? 'Открытых задач на вас нет.' : '',
    groups: ok ? groupIssues(result.issues).map((g) => ({ id: g.id, title: g.title, issues: g.issues.map((i) => issueRow(i, mrsOfIssue(i, mrs), project, input)) })) : [],
    notes: (result?.notes ?? []).map((note) => `Jira ${note}`),
  };
}

function mrRow(mr: Mr, why: Attention | undefined, input: CardInput): MrRow {
  const tone = pipelineTone(mr.pipeline);
  return {
    key: mr.key,
    number: mrNumber(mr.kind, mr.number),
    title: mr.title,
    pipeline: { text: `пайплайн: ${mr.pipeline ?? '—'}`, tone },
    approvals: mr.approvals ?? '',
    draft: mr.draft,
    reasons: (why?.kinds ?? []).filter((k) => k !== 'pipeline-failed').map((k) => ATTENTION_TEXT[k]),
    attention: !!why,
    where: `${mr.path} · ${mr.sourceBranch}`,
    ref: { kind: mr.kind, host: mr.host, path: mr.path, number: mr.number },
    actions: mrActions(mr, why?.kinds ?? [], input.hasSession(mr.key)),
  };
}

function mrSection(id: MrSection['id'], title: string, mrs: Mr[], empty: string, attention: Map<string, Attention>, input: CardInput): MrSection {
  const sorted = byAttention(mrs, attention);
  return { kind: 'mrs', id, title: `${title}: ${mrs.length}`, empty: mrs.length ? '' : empty, rows: sorted.slice(0, MAX_MR_ROWS).map((mr) => mrRow(mr, attention.get(mr.key), input)), more: Math.max(0, sorted.length - MAX_MR_ROWS) };
}

/** Карточка проекта из одного снимка (FR-11002..FR-11007): Jira, мои MR/PR, MR на моё ревью; разделы источника, который не ответил, не показываются. */
export function buildCard(input: CardInput): Card {
  const { project, data } = input;
  const level = levelOfProject(project, data);
  const card: Card = { project: project?.name ?? 'Статус', level, summary: '', notes: [], updated: data ? `обновлено ${ago(data.at, input.now)}` : '', loading: input.loading, pending: false, sections: [] };
  if (!project || !hasStatusSources(project)) {
    card.notes.push({ text: 'У проекта нет источников: включите GitHub, GitLab или Jira в свойствах проекта.', error: false });
    return card;
  }
  if (!data) {
    card.pending = true;
    return card;
  }
  const mine = usable(data.mine);
  const review = usable(data.review);
  const code = hasCodeHost(project);
  const attention = new Map(attentionOfSnapshot(data).map((a) => [a.mr.key, a]));
  if (code) card.summary = `${LEVEL_TEXT[level]}${attention.size ? ` · требует внимания: ${attention.size}` : ''}`;
  const errors = codeErrors(data);
  for (const text of errors) card.notes.push({ text, error: true });
  // Ни ошибки, ни данных: у репозиториев нет remote GitHub либо GitLab, откуда брать MR.
  if (code && mine === null && review === null && !errors.length) {
    card.notes.push({ text: 'MR/PR недоступны: у репозиториев проекта нет remote GitHub или GitLab, на который залогинены gh или glab.', error: false });
  }
  if (project.jira?.enabled) card.sections.push(jiraSection(data, project, [...(mine ?? []), ...(review ?? [])], input));
  if (code) {
    if (mine !== null) card.sections.push(mrSection('mine', 'Мои MR/PR', mine.filter((mr) => mr.state === 'open'), 'У вас нет открытых MR/PR.', attention, input));
    if (review !== null) card.sections.push(mrSection('review', 'Ждут моего ревью', reviewQueue(review), 'Ревью от вас никто не ждёт.', attention, input));
  }
  return card;
}

// ---------- детали задачи Jira (FR-11006) ----------

export interface IssueDetailView {
  facts: string[];
  description: string;
  commentsTitle: string;
  comments: { head: string; text: string }[];
}

/** Детали раскрытой задачи: факты, описание, последние комментарии. */
export function issueDetailView(details: JiraDetails, now: number): IssueDetailView {
  const { issue: full, comments, total } = details;
  const facts = [
    full.type && `Тип: ${full.type}`,
    `Статус: ${full.status || '—'}`,
    full.priority && `Приоритет: ${full.priority}`,
    `Исполнитель: ${full.assignee ?? 'не назначен'}`,
    full.reporter && `Автор: ${full.reporter}`,
    full.labels.length && `Метки: ${full.labels.join(', ')}`,
  ].filter(Boolean) as string[];
  return {
    facts,
    description: full.description || 'Описания нет.',
    commentsTitle: comments.length ? `Комментарии (последние ${comments.length} из ${total})` : '',
    comments: comments.map((c) => {
      const when = timeOf(c.created);
      return { head: `${c.author}${when ? ` · ${ago(when, now)}` : ''}`, text: c.text };
    }),
  };
}

// ---------- текст карточки ----------

/** Подпись кнопки «Обновить»: идёт загрузка - «Обновляется…». */
export const reloadLabel = (loading: boolean): string => (loading ? 'Обновляется…' : 'Обновить');

/**
 * Текст карточки в порядке, в котором его читает человек (`innerText` карточки S08 ai-cyborg): шапка, сводка, пояснения, разделы; у раскрытой задачи - её детали.
 * Вид рисует те же строки в том же порядке; сравнение с эталоном S8 идёт по этому тексту.
 */
export function cardText(card: Card, details: ReadonlyMap<string, IssueDetailView | 'loading' | { error: string }> = new Map()): string {
  const out: string[] = [card.project, card.updated, reloadLabel(card.loading)];
  if (card.pending) out.push('Загрузка…');
  if (card.summary) out.push(card.summary);
  for (const note of card.notes) out.push(note.text);
  for (const section of card.sections) {
    out.push(section.title);
    if (section.kind === 'jira') {
      if (section.pending) out.push('Загрузка…');
      if (section.error) out.push(section.error);
      if (section.empty) out.push(section.empty);
      for (const group of section.groups) {
        out.push(group.title);
        for (const issue of group.issues) {
          out.push(issue.key, issue.summary, issue.status);
          if (issue.priority) out.push(issue.priority);
          for (const chip of issue.mrs) out.push(chip.label);
          if (issue.when) out.push(issue.when);
          out.push(issue.session ? 'К сессии' : 'Начать');
          const entry = details.get(issue.key);
          if (entry === 'loading') out.push('Загрузка…');
          else if (entry && 'error' in entry) out.push(entry.error, 'Открыть в Jira');
          else if (entry) {
            out.push(...entry.facts, entry.description);
            if (entry.commentsTitle) out.push(entry.commentsTitle, ...entry.comments.flatMap((c) => [c.head, c.text]));
            out.push('Открыть в Jira');
          }
        }
      }
      out.push(...section.notes);
    } else {
      if (section.empty) out.push(section.empty);
      for (const row of section.rows) {
        out.push(row.number, row.title, row.pipeline.text);
        if (row.approvals) out.push(row.approvals);
        if (row.draft) out.push('черновик');
        out.push(...row.reasons, row.where, ...row.actions.map((a) => a.label));
      }
      if (section.more) out.push(`и ещё ${section.more}`);
    }
  }
  return out.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
}
