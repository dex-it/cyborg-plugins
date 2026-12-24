import type { SessionLabels } from '@cyborg-plugins/contracts';
import { decideStart, findSession, objectKey, StartGuard, toBinding } from './binding.ts';
import { messageOf, type TrackersEnv } from './env.ts';
import {
  mrKey,
  mrPrompt,
  mrUrl,
  refOfMrUrl,
  validateMrDetailsArgs,
  validateMrListArgs,
  validateMrStart,
  type Mr,
  type MrDetailsResult,
  type MrRef,
} from './mrs-model.ts';
import { MrsService } from './mrs-service.ts';
import { createPrLookup } from './pr-lookup.ts';
import { mrNumber, mrStatusText } from './mrs-view-model.ts';
import { sourceKey, validateOpenArgs } from './refs.ts';
import { MAX_TRACKED } from './tasks-list.ts';
import { showArea } from './tasks.ts';

// Вид «MR и PR»: команды, привязка MR к сессии и старт сессии на ревью, доработку и разбор пайплайна (src/main/main.ts, src/renderer/app.ts ai-cyborg: каналы mrs:*, startMr, applyMrStatuses).
// Привязка - метки сессии у `sessions` (`cyborg.sessions` 1.2, в памяти, FR-2014); первое сообщение собирается из проверенной ссылки (FR-2011).

/** Каналы ai-cyborg и команды этой части; проверяется тестом. */
export const MR_CHANNELS = { 'mrs:list': 'trackers.mrs.list', 'mrs:open': 'trackers.mrs.open', 'mrs:details': 'trackers.mrs.details' } as const;

/** Ответ `mrs.start`: сессия открыта (или уже была), нужен выбор репозитория, либо в проекте нет репозитория этого MR. */
export type MrStartReply =
  | { action: 'created'; sessionId: string }
  | { action: 'switched'; sessionId: string }
  | { action: 'menu'; repos: string[] }
  | { action: 'none' }
  | { error: string };

/** Что вид и тесты видят о привязках: MR проекта, у которых есть живая сессия. */
export interface BoundMr {
  readonly sessionId: string;
  readonly projectId: string;
  readonly key: string;
  readonly ref: MrRef;
}

/** Метка вкладки: «!7 Название» и «открыт · успешен» (вкладка складывает их с названием сессии: `CC3 · !7 Название · открыт · успешен`, FR-2013). */
export function mrBinding(projectId: string, mr: Pick<Mr, 'key' | 'kind' | 'number' | 'title' | 'state' | 'draft' | 'pipeline' | 'url'>): ReturnType<typeof toBinding> {
  return toBinding(projectId, {
    key: mr.key,
    title: `${mrNumber(mr.kind, mr.number)} ${mr.title}`,
    status: `${mrStatusText(mr)} · ${mr.pipeline ?? '—'}`,
    url: mr.url,
  });
}

export function activateMrs(env: TrackersEnv): void {
  const { ctx, service, reg } = env;
  const mrs = new MrsService(service);
  // Открытый PR/MR ветки для подстановки `{pr}` кнопок-команд.
  ctx.subscriptions.add(ctx.contracts.provide('cyborg.pr-lookup', '1.0', createPrLookup(async () => (await env.projects()?.list()) ?? [], mrs)));
  const guard = new StartGuard();
  /** Последнее известное о MR: название и пайплайн для метки. */
  const seen = new Map<string, Mr>();

  const warn = (what: string, error: unknown): void => ctx.log(`${what}: ${messageOf(error)}`, 'warn');

  /** MR проекта с живой сессией: ссылка берётся из адреса в метке, проверяется как аргумент канала. */
  async function bound(projectId: string): Promise<BoundMr[]> {
    const sessions = env.sessions();
    if (typeof sessions?.list !== 'function' || typeof sessions.labels !== 'function') return [];
    const out: BoundMr[] = [];
    for (const info of await sessions.list()) {
      const binding = (await sessions.labels(info.id))?.mr;
      const parsed = binding === undefined ? null : objectKey(binding.key);
      const ref = binding?.url === undefined ? null : refOfMrUrl(binding.url);
      if (parsed === null || ref === null || parsed.projectId !== projectId) continue;
      out.push({ sessionId: info.id, projectId, key: parsed.key, ref });
    }
    return out;
  }

  const SEEN_MAX = 2000;
  /** Запоминает MR выборки: название и пайплайн нужны метке при старте сессии и когда вызов деталей упал (прежний пайплайн остаётся, как в `applyMrStatuses` ai-cyborg). */
  function remember(list: readonly Mr[]): void {
    for (const mr of list) {
      const prev = seen.get(mr.key);
      seen.delete(mr.key);
      seen.set(mr.key, { ...mr, pipeline: mr.pipeline ?? prev?.pipeline ?? null });
    }
    while (seen.size > SEEN_MAX) seen.delete(seen.keys().next().value as string);
  }

  /** Заголовки вкладок следуют за статусом MR по мере обновления вида (FR-2013). */
  async function applyStatuses(projectId: string): Promise<void> {
    const sessions = env.sessions();
    if (typeof sessions?.setLabels !== 'function') return;
    for (const b of await bound(projectId)) {
      const mr = seen.get(b.key);
      if (mr) await sessions.setLabels(b.sessionId, { mr: mrBinding(projectId, mr) }).catch((error: unknown) => warn('метка сессии MR не обновлена', error));
    }
  }

  reg('trackers.mrs.list', async (projectId, filter, tracked, recheck) => {
    const args = validateMrListArgs(projectId, filter, tracked, recheck);
    if (!args) throw new Error('Некорректные аргументы trackers.mrs.list');
    // MR с сессией - из меток сессий (вид их не знает), плюс то, что вид назвал сам; сверх предела не берётся (FR-2016).
    const wanted = new Map<string, MrRef>();
    for (const ref of args.tracked) wanted.set(mrKey(ref), ref);
    for (const b of await bound(args.projectId).catch(() => [])) wanted.set(mrKey(b.ref), b.ref);
    const refs = [...wanted.values()].slice(0, MAX_TRACKED);
    const result = await mrs.listMrs(args.projectId, args.filter, refs, args.recheck);
    remember([...result.mrs, ...result.tracked]);
    void applyStatuses(args.projectId).catch((error: unknown) => warn('статусы MR не применены к вкладкам', error));
    return result;
  });

  reg('trackers.mrs.details', async (id, projectId) => {
    const valid = validateMrDetailsArgs(id);
    if (valid === null) throw new Error('Некорректные аргументы trackers.mrs.details');
    const details = await mrs.details(valid);
    if (details && typeof projectId === 'string') void applyDetails(projectId, details).catch((error: unknown) => warn('детали MR не применены к вкладкам', error));
    return details;
  });

  /** Детали ложатся в известные MR и обновляют метки их сессий. */
  async function applyDetails(projectId: string, details: MrDetailsResult): Promise<void> {
    remember(details.tracked);
    for (const d of details.details) {
      const mr = seen.get(d.key);
      if (mr) seen.set(d.key, { ...mr, pipeline: d.pipeline ?? mr.pipeline, approvals: d.approvals ?? mr.approvals, comments: d.comments ?? mr.comments });
    }
    await applyStatuses(projectId);
  }

  reg('trackers.mrs.open', async (arg) => {
    const ref = validateOpenArgs(arg);
    if (!ref) throw new Error('Некорректные аргументы trackers.mrs.open');
    const shell = ctx.os.shell;
    if (typeof shell?.openExternal !== 'function') return { error: 'у плагина нет права открывать адреса в браузере' };
    try {
      await shell.openExternal(mrUrl(ref));
      return {};
    } catch (error) {
      return { error: messageOf(error) || 'браузер не открылся' };
    }
  });

  /** Привязанные MR проекта: вид строит по ним строки MR вне списка и «К сессии». */
  // Возврат из сессии к строке списка (FR-1031), как `trackers.tasks.reveal`: область «MR и PR», затем метка строки. Открыта плагинам.
  const view = ctx.views.channel('mrs');
  reg('trackers.mrs.reveal', async (key) => {
    const text = String(key);
    const at = text.indexOf('\u0000');
    if (at < 0) return { posted: false, shown: false };
    const shown = await showArea(ctx, 'mrs');
    await view.post({ type: 'reveal', projectId: text.slice(0, at), key: text.slice(at + 1) }).catch(() => undefined);
    return { posted: true, shown };
  });
  // Смена и правка проектов и их источников: вид не перезапрашивает список при каждом показе и должен узнать об этом сам.
  const tell = (sourcesOf?: string): void => void view.post({ type: 'project', ...(sourcesOf !== undefined && { sourcesOf }) }).catch(() => undefined);
  const subProjects = env.projects()?.onChange(() => tell());
  void subProjects?.catch((error: unknown) => warn('подписка на проекты для списка MR не взялась', error));
  ctx.subscriptions.add(env.settings.onChange(tell));
  reg('trackers.mrs.bound', async (projectId) => (typeof projectId === 'string' ? (await bound(projectId)).map((b) => ({ sessionId: b.sessionId, key: b.key, ref: b.ref })) : []));

  /**
   * «Ревью», «Доработать», «CI»: сессия открыта - вернуться к ней; иначе новая с первым сообщением из проверенной ссылки.
   * Репозиторий - тот, чей remote указывает на трекер MR (по источникам проекта, не по словам вида); их несколько - вид спрашивает и повторяет вызов с выбором.
   */
  reg('trackers.mrs.start', async (projectId, start, repo): Promise<MrStartReply> => {
    if (typeof projectId !== 'string') throw new Error('Некорректные аргументы trackers.mrs.start');
    const checked = validateMrStart(start);
    if (!checked) throw new Error('Некорректные аргументы trackers.mrs.start');
    const sessions = env.sessions();
    if (typeof sessions?.create !== 'function') return { error: 'нужен плагин sessions версии 1.2 или новее: сессию по MR открыть нечем' };
    const { mr: ref, intent } = checked;
    const key = mrKey(ref);
    if (!guard.begin(projectId, key)) return { error: 'сессия по этому MR уже открывается' };
    try {
      const existing = await findSession(sessions, 'mr', projectId, key);
      if (existing !== null) {
        await sessions.reveal(existing);
        return { action: 'switched', sessionId: existing };
      }
      const project = (await env.projects()?.list())?.find((p) => p.id === projectId);
      if (!project) return { error: 'Проект не найден' };
      const resolved = await service.resolveSources(projectId);
      const source = resolved.sources.get(sourceKey(ref));
      const decision = decideStart(false, source?.repos ?? [], project.repos);
      let cwd: string;
      if (decision.action === 'menu') {
        // Выбор вида принимается только из репозиториев MR в этом проекте.
        if (typeof repo !== 'string' || !decision.repos.includes(repo)) return { action: 'menu', repos: decision.repos };
        cwd = repo;
      } else if (decision.action === 'create') cwd = decision.repo;
      else return { action: 'none' };
      const prior = seen.get(key);
      const mr: Mr = prior ?? { ...ref, key, title: '', author: '', sourceBranch: '', targetBranch: '', draft: false, state: 'open', pipeline: null, approvals: null, url: mrUrl(ref), createdAt: '', updatedAt: '', own: false, repos: [] };
      const labels: SessionLabels = { mr: mrBinding(projectId, mr) };
      const template = checked.button === undefined ? await env.template(`mr.${intent}`) : await env.own('mr', checked.button);
      const handle = await sessions.create({ cwd, prompt: mrPrompt(ref, intent, template), labels });
      remember([mr]);
      return { action: 'created', sessionId: handle.sessionId };
    } catch (error) {
      return { error: messageOf(error) };
    } finally {
      guard.end(projectId, key);
    }
  });
}
