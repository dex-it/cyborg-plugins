import type { Agent, AgentEvent, AgentFacts, AgentToolsEndpoint, DocumentInfo, LaunchSpec, OsPty, PluginContext, Provider, PtyHandle, Remote } from '@cyborg-harness/contracts';
import { validateCreateInput, type CreateInput } from './args.ts';
import { describe, sessionChange } from './events.ts';
import { assertNoPrelaunch, PRELAUNCH_AGENT, PRELAUNCH_GONE, PRELAUNCH_PROVIDER, withPrelaunch } from './prelaunch.ts';
import type { Numbers } from './numbers.ts';
import { collectFragments } from './prompt.ts';
import type { Registry, Tab, TermSize } from './registry.ts';
import type { Lineage } from './delegation.ts';
import type { AgentExtended, SessionLabelsPatch } from '@cyborg-plugins/contracts';

// Жизненный цикл сессии: открыть (проверка каталогов, выбор агента, запуск в pty потребителя), следить за событиями агента и выходом процесса,
// подхватить оставленные pty после перезапуска хоста, восстановить вышедшую сессию вручную. Источник: src/main/sessions.ts (create, onExit),
// пилот ядра playground/plugins/sessions.

const COLS = 120;
const ROWS = 40;
/** Факты агента (`claude --version` через оболочку входа) - лишний процесс на каждый запуск; найденный агент меняется редко. */
const FACTS_TTL_MS = 60_000;

type AgentProvider = Provider<Remote<Agent>>;

/** Результат открытия: сессия и билет терминала для вида (`ctx.terminal.open` во фрейме). */
export interface Opened {
  readonly sessionId: string;
  readonly title: string;
  readonly ticket: string;
}

/**
 * Данные документа вкладки: с ними сессия возвращается после перезапуска. `pty` («id:pid») по документу находит оставленный процесс при активации:
 * id в таблице ядра считает с нуля при каждом запуске приложения, и без pid документ прошлого запуска мог бы подхватить чужой процесс с тем же id.
 * Меток, промпта и вывода здесь нет: привязка задачи и MR - только память (FR-1015, FR-2014).
 */
interface Saved {
  readonly agent: string;
  readonly sessionId: string;
  readonly pty: string;
  readonly cwd: string;
  readonly addDirs: readonly string[];
  readonly resumeId?: string;
  readonly project?: string;
  /** С ними открыта дочерняя: восстановленная вкладка продолжает на них же. */
  readonly model?: string;
  readonly effort?: string;
  /** Кто открыл сессию и к какой семье она относится: метка и цвет вкладки (рисует вид). */
  readonly lineage: Lineage;
}

/** Точки подключения делегирования (delegate.ts): сессия получает MCP-инструменты, плагин Claude Code и учёт состояния. Без него launcher работает как до M-04. */
export interface LauncherHooks {
  /** Перед запуском: токен и адрес сервера MCP, дополнения к промпту и аргументы запуска (ключ плагина Claude Code). */
  prepare(sessionId: string, child: boolean): Promise<{ tools?: AgentToolsEndpoint; fragments: readonly string[]; args: readonly string[] }>;
  lineageOf(parent: string | undefined): Lineage;
  /** Вкладка добавлена в реестр. */
  attach(tab: Tab, lineage: Lineage, adopted: boolean): void;
  /** Событие агента сессии. */
  event(tab: Tab, e: AgentEvent): void;
  /** Поставщик сессии отвечает, примет ли она ввод (cyborg.agent 1.2): `ask` спрашивает его сейчас. */
  useInput?(sessionId: string, ask: () => Promise<boolean>): void;
  /** `onInput` поставщика сессии. */
  input?(sessionId: string, accepts: boolean): void;
  /** Запуск не удался: токен отозван, очередь снята. */
  ended(sessionId: string): void;
  /** Процесс вышел: вкладка остаётся (или уже убрана), токен отозван. */
  exited?(sessionId: string, code: number): void;
  /** Вкладку закрыл человек или инструмент: процесс завершён после того, как вкладку убрали из реестра (до `ended`). */
  closed?(sessionId: string): void;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Поставщик может назвать размер терминала сверх `LaunchSpec`: удалённая вкладка открывается в размере pty на хосте. */
function sized(spec: LaunchSpec): { spec: LaunchSpec; size?: TermSize } {
  const { size, ...rest } = spec as LaunchSpec & { readonly size?: unknown };
  const fits = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0 && (v as number) <= 1000;
  return isRecord(size) && fits(size.cols) && fits(size.rows) ? { spec: rest, size: { cols: size.cols, rows: size.rows } } : { spec: rest };
}
const field = (data: unknown, key: string): string | undefined => {
  const value = isRecord(data) ? data[key] : undefined;
  return typeof value === 'string' ? value : undefined;
};
const strings = (data: unknown, key: string): string[] => {
  const value = isRecord(data) ? data[key] : undefined;
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : [];
};

const dataOf = (saved: Saved) => ({
  agent: saved.agent,
  sessionId: saved.sessionId,
  pty: saved.pty,
  cwd: saved.cwd,
  addDirs: [...saved.addDirs],
  ...(saved.resumeId !== undefined && { resumeId: saved.resumeId }),
  ...(saved.project !== undefined && { project: saved.project }),
  ...(saved.model !== undefined && { model: saved.model }),
  ...(saved.effort !== undefined && { effort: saved.effort }),
  ...(saved.lineage.parent !== undefined && { parent: saved.lineage.parent }),
  ...(saved.lineage.parentNumber !== undefined && { parentNumber: saved.lineage.parentNumber }),
  ...(saved.lineage.family !== undefined && { family: saved.lineage.family }),
});
/** Родитель и семья из документа вкладки. */
const lineageIn = (data: unknown): Lineage => {
  const parent = field(data, 'parent');
  const family = field(data, 'family');
  const number = isRecord(data) && typeof data.parentNumber === 'number' && Number.isInteger(data.parentNumber) ? data.parentNumber : undefined;
  return { ...(parent !== undefined && { parent }), ...(number !== undefined && { parentNumber: number }), ...(family !== undefined && { family }) };
};
const byId = (a: { pluginId: string }, b: { pluginId: string }): number => (a.pluginId < b.pluginId ? -1 : a.pluginId > b.pluginId ? 1 : 0);

const choiceOf = ({ model, effort }: { model?: string | undefined; effort?: string | undefined }): { model?: string; effort?: string } => ({
  ...(model !== undefined && { model }),
  ...(effort !== undefined && { effort }),
});

export interface OpenOptions {
  readonly labels?: SessionLabelsPatch;
  readonly parent?: string;
  /** Проект открывшей сессии: каталоги дочерней проверяются по нему. */
  readonly project?: string;
}

export interface Launcher {
  /** Поставщики `cyborg.agent` по порядку id. */
  agents(): AgentProvider[];
  open(input: CreateInput, options?: OpenOptions): Promise<Opened>;
  /** Модели и effort агента, который откроется без названного (дочерняя open_session); выбора нет - `undefined`. */
  choices(): Promise<{ models: readonly string[]; efforts: readonly string[] } | undefined>;
  /** Восстановление вышедшей сессии вручную в её вкладке (`sessions.restore`). */
  restore(doc: string): Promise<Opened>;
  /** Новый билет на идущую сессию: вид после перезагрузки окна просит его, прежний одноразовый. */
  present(sessionId: string): Promise<string>;
  /** Вопрос о команде проекта перед запуском, если он нужен сессии этого агента; отказ - исключение. */
  confirmPrelaunch(agent: string, projectId: string): Promise<void>;
  /** При активации: оставленные pty возвращаются на свои вкладки. */
  adopt(): Promise<void>;
}

/**
 * Дополнительные аргументы запуска (ключ плагина Claude Code) встают сразу за именем скрипта: оболочка входа получает `-lc <скрипт> <argv0> <аргументы claude...>`,
 * а скрипт агента передаёт "$@" в claude. Форма другая (агент не из семьи claude) - запуск идёт как есть.
 */
function withArgs(spec: LaunchSpec, extra: readonly string[]): LaunchSpec {
  if (extra.length === 0 || spec.args[0] !== '-lc' || spec.args.length < 3) return spec;
  return { ...spec, args: [...spec.args.slice(0, 3), ...extra, ...spec.args.slice(3)] };
}

export function createLauncher(ctx: PluginContext, pty: OsPty, registry: Registry, numbers: Numbers, hooks?: LauncherHooks): Launcher {
  const factsCache = new Map<string, { at: number; facts: AgentFacts }>();
  const agents = (): AgentProvider[] => ctx.contracts.all('cyborg.agent', 1).toSorted(byId);

  async function factsOf(provider: AgentProvider): Promise<AgentFacts> {
    const cached = factsCache.get(provider.pluginId);
    if (cached && Date.now() - cached.at < FACTS_TTL_MS) return cached.facts;
    const facts = await provider.impl.facts();
    if (facts.found) factsCache.set(provider.pluginId, { at: Date.now(), facts });
    else factsCache.delete(provider.pluginId);
    return facts;
  }

  async function choices(): Promise<{ models: readonly string[]; efforts: readonly string[] } | undefined> {
    const { facts } = await pick(undefined);
    const { models = [], efforts = [] } = facts.capabilities;
    return models.length > 0 || efforts.length > 0 ? { models, efforts } : undefined;
  }

  /** Агент по имени плагина; не назван - первый найденный по порядку id. */
  async function pick(name: string | undefined): Promise<{ provider: AgentProvider; facts: AgentFacts }> {
    const all = agents();
    if (name !== undefined) {
      const provider = all.find((p) => p.pluginId === name);
      if (!provider) throw new Error(`агента ${name} нет`);
      const facts = await factsOf(provider);
      if (!facts.found) throw new Error(`${facts.title}: программа не найдена`);
      return { provider, facts };
    }
    let first: AgentFacts | undefined;
    for (const provider of all) {
      const facts = await factsOf(provider).catch((error: unknown) => {
        ctx.log(`${provider.pluginId}: факты - ${String(error)}`, 'warn');
        return undefined;
      });
      if (facts?.found) return { provider, facts };
      first ??= facts;
    }
    throw new Error(first ? `${first.title}: программа не найдена` : 'нет ни одного агента (cyborg.agent)');
  }

  /**
   * Проект сессии (sessionProject в ai-cyborg): все каталоги входят в репозитории одного проекта. Названный (проект открывшей или вкладки) берётся
   * только он; иначе выбранный в окне, затем проект ровно с этими репозиториями, затем первый подходящий.
   */
  async function projectFor(input: CreateInput, wanted: string | undefined): Promise<string> {
    const projects = ctx.contracts.get('cyborg.projects', 1);
    if (!projects) throw new Error('cyborg.projects недоступен: проекты не загружены');
    const dirs = [input.cwd, ...input.addDirs];
    const all = await projects.list();
    const fits = all.filter((p) => dirs.every((d) => p.repos.includes(d)));
    if (wanted !== undefined) {
      if (fits.some((p) => p.id === wanted)) return wanted;
      throw new Error('Каталог не входит в репозитории проектов');
    }
    const selected = (await projects.selected().catch(() => null))?.id;
    const found = fits.find((p) => p.id === selected) ?? fits.find((p) => p.repos.length === dirs.length) ?? fits[0];
    if (!found) throw new Error('Каталог не входит в репозитории проектов');
    return found.id;
  }

  /** `history` агента ограничена последними записями: избранная сессия старше них спрашивается по номеру (член `namedHistory` агента; нет члена - её не найти). */
  async function inHistory(provider: AgentProvider, cwd: string, id: string): Promise<boolean> {
    if ((await provider.impl.history(cwd)).some((h) => h.id === id)) return true;
    const impl = provider.impl as Remote<AgentExtended>;
    const named = (await impl.namedHistory?.(cwd, [id]).catch(() => [])) ?? [];
    return named.some((h) => h.id === id);
  }

  let prelaunchSeen = false;
  /** Согласие запускать без команды действует, пока поставщика нет: при перезапуске сессии вопрос не повторяется после остановки процесса. */
  let withoutPrelaunch = false;
  // `consumes` с отбором по плагину, а не `optional`: тот связал бы с любым поставщиком, когда `managed-env` выключен.
  function prelaunch() {
    const impl = ctx.contracts.all('cyborg.prelaunch', 1).find((p) => p.pluginId === PRELAUNCH_PROVIDER)?.impl;
    if (impl) {
      prelaunchSeen = true;
      withoutPrelaunch = false;
    }
    return impl;
  }
  // На старте ядро поднимает владельца слоя окружения раньше остальных: пропажу поставщика после этого видно здесь.
  ctx.subscriptions.add(ctx.contracts.onChange('cyborg.prelaunch', () => void prelaunch()));
  prelaunch();

  async function confirmPrelaunch(agent: string, projectId: string): Promise<void> {
    if (agent !== PRELAUNCH_AGENT) return;
    const provider = prelaunch();
    if (provider) return provider.ready(projectId);
    if (!prelaunchSeen || withoutPrelaunch) return;
    if ((await ctx.dialogs.show(PRELAUNCH_GONE)) !== 'skip') throw new Error('Запуск отменён: команда перед запуском недоступна, плагин «Окружение» не работает');
    withoutPrelaunch = true;
  }

  /** Запуск с командой проекта; подтверждение сверяется заново: пока шли вопрос и подготовка, репозитории и команда могли смениться. */
  async function gated(agent: string, projectId: string, spec: LaunchSpec): Promise<LaunchSpec> {
    assertNoPrelaunch(spec);
    if (agent !== PRELAUNCH_AGENT) return spec;
    const provider = prelaunch();
    // Пропал между вопросом и запуском - отказ, а не запуск без команды.
    if (!provider && prelaunchSeen && !withoutPrelaunch) throw new Error('Запуск отменён: плагин «Окружение» перестал отвечать, команда перед запуском не получена');
    const command = await provider?.command(projectId, spec.cwd);
    return command ? withPrelaunch(spec, command) : spec;
  }

  async function present(sessionId: string): Promise<string> {
    const handle = registry.live(sessionId)?.handle;
    if (!handle) throw new Error(`сессии ${sessionId} нет`);
    return handle.share();
  }

  /**
   * Сессия за вкладкой: события агента, выход процесса, документ. Общее у нового запуска и у подхвата оставленного pty.
   * Возвращает запуск слежения за событиями: он ждёт фактов поставщика, а подхват не должен ждать их, пока идёт льготный срок ядра.
   */
  function track(tab: Tab, handle: PtyHandle, agentOf: () => AgentProvider | undefined, saved: Saved): (facts: AgentFacts) => void {
    const { sessionId } = tab;
    let name = tab.agent;
    let over = false;
    let unwatch: (() => void) | undefined;
    let resumeId = saved.resumeId;
    handle.onExit((exit) => {
      over = true;
      const closedByUser = registry.get(sessionId) !== tab;
      if (!closedByUser) registry.ended(sessionId);
      registry.emit(tab, { type: 'exit', code: exit.code });
      if (closedByUser) hooks?.closed?.(sessionId);
      if (hooks?.exited) hooks.exited(sessionId, exit.code);
      else hooks?.ended(sessionId);
      unwatch?.();
      const provider = agentOf();
      if (!provider) return;
      void provider.impl.ended(sessionId, exit).then(
        (hint) => ctx.log(`${name} ${sessionId}: вышла с ${String(exit.code)}${hint ? ` - ${hint.message}` : ''}`),
        () => ctx.log(`${name} ${sessionId}: вышла с ${String(exit.code)}`),
      );
    });
    return (facts) => {
      name = facts.id;
      const provider = agentOf();
      if (over || !provider || !facts.capabilities.events) return;
      const { acceptsInput, onInput } = provider.impl;
      let input: Promise<{ dispose(): unknown }> | undefined;
      if (facts.capabilities.input && acceptsInput && onInput && hooks?.useInput) {
        hooks.useInput(sessionId, () => acceptsInput(sessionId));
        input = Promise.resolve(onInput(sessionId, (accepts) => hooks.input?.(sessionId, accepts)));
        input.catch((error: unknown) => ctx.log(`${facts.id} ${sessionId}: признак ввода - ${String(error)}`, 'warn'));
      }
      const watch = provider.impl.watch(sessionId, (e) => {
        ctx.log(`${facts.id} ${sessionId}: ${describe(e)}`);
        hooks?.event(tab, e);
        const change = sessionChange(e);
        if (change) registry.emit(tab, change);
        // Документ закрыт человеком - сохранять некуда.
        if (e.type === 'session' && registry.get(sessionId) === tab) {
          resumeId = e.resumeId;
          void ctx.documents.save(tab.doc, { data: dataOf({ ...saved, resumeId }) }).catch(() => undefined);
        }
      });
      unwatch = () => {
        void watch.then((w) => w.dispose());
        void input?.then((s) => s.dispose()).catch(() => undefined);
      };
    };
  }

  async function open(input: CreateInput, options: OpenOptions = {}, existing?: DocumentInfo): Promise<Opened> {
    // Восстановленная вкладка остаётся в своём проекте; проекта не стало - подбирается заново.
    const kept = field(existing?.data, 'project');
    const project = await projectFor(input, options.project ?? kept).catch((error: unknown) => {
      if (options.project === undefined && kept !== undefined) return projectFor(input, undefined);
      throw error;
    });
    const { provider, facts } = await pick(input.agent);
    if (input.resumeId !== undefined) {
      if (!facts.capabilities.resume) throw new Error(`${facts.title}: продолжение сессий не поддерживается`);
      // Только явная просьба продолжить прошлую сессию сверяется с историей (session:resume); документ своей сессии сверять не с чем: журнал мог уйти, а `ended` назовёт причину.
      if (existing === undefined && facts.capabilities.history && !(await inHistory(provider, input.cwd, input.resumeId))) throw new Error('Журнал сессии не найден');
    }
    // До токена и файлов агента: отказ на вопрос не оставляет следов.
    await confirmPrelaunch(provider.pluginId, project);
    // Файлы событий агента лежат в общем `plugin-data`: счётчик и время двух окон могут совпасть, поэтому в id есть случайная часть.
    const sessionId = `s${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
    // Восстановленная вкладка остаётся в своей семье (родитель и семья лежат в документе), новая - у того, кто её открыл.
    const lineage: Lineage = existing !== undefined ? lineageIn(existing.data) : (hooks?.lineageOf(options.parent) ?? {});
    const prepared = await hooks?.prepare(sessionId, lineage.parent !== undefined);
    const promptFragments = [...(await collectFragments(ctx.contracts.all('cyborg.session-prompt', 1), (m) => ctx.log(m))), ...(prepared?.fragments ?? [])];
    let handle: PtyHandle;
    let size: TermSize | undefined;
    try {
      const spec = await provider.impl.launch({
        sessionId,
        cwd: input.cwd,
        ...(input.addDirs.length > 0 && { extraDirs: input.addDirs }),
        ...(input.prompt !== undefined && { prompt: input.prompt }),
        ...(input.resumeId !== undefined && { resumeId: input.resumeId }),
        ...(input.model !== undefined && { model: input.model }),
        ...(input.effort !== undefined && { effort: input.effort }),
        ...(promptFragments.length > 0 && { promptFragments }),
        ...(prepared?.tools && { tools: prepared.tools }),
      });
      try {
        const asked = sized(spec);
        size = asked.size;
        const launch = await gated(provider.pluginId, project, withArgs(asked.spec, prepared?.args ?? []));
        handle = await pty.spawn({ ...launch, cols: size?.cols ?? COLS, rows: size?.rows ?? ROWS, persist: true, describedBy: provider.pluginId });
      } catch (error) {
        // Поставщик уже завёл файлы сессии: убирает он.
        await provider.impl.ended(sessionId, { code: -1 }).catch(() => undefined);
        throw error;
      }
    } catch (error) {
      factsCache.delete(provider.pluginId);
      hooks?.ended(sessionId);
      throw error;
    }
    const title = existing?.title ?? `${facts.title} ${String(numbers.issue())}`;
    const saved: Saved = { agent: provider.pluginId, sessionId, pty: `${handle.id}:${String(handle.pid)}`, cwd: input.cwd, addDirs: input.addDirs, lineage, project, ...(input.resumeId !== undefined && { resumeId: input.resumeId }), ...choiceOf(input) };
    let doc: string;
    try {
      await numbers.saved();
      if (existing) {
        doc = existing.id;
        await ctx.documents.save(doc, { title, data: dataOf(saved) });
      } else doc = await ctx.documents.open('session', { title, data: dataOf(saved) });
    } catch (error) {
      hooks?.ended(sessionId);
      await handle.kill().catch(() => undefined);
      throw error;
    }
    const previous = registry.byDoc(doc);
    if (previous) registry.remove(previous.sessionId);
    const tab: Tab = { sessionId, doc, title, agent: provider.pluginId, dirs: [input.cwd, ...input.addDirs], project, ...(input.resumeId !== undefined && { resumeId: input.resumeId }), handle, ...(size && { size }) };
    registry.add(tab);
    hooks?.attach(tab, lineage, false);
    if (options.labels) registry.setLabels(sessionId, options.labels);
    track(tab, handle, () => provider, saved)(facts);
    ctx.log(`${facts.title}: сессия ${sessionId}, pid ${String(handle.pid)}`);
    return { sessionId, title, ticket: await handle.share() };
  }

  async function restore(docId: string): Promise<Opened> {
    const doc = (await ctx.documents.list()).find((d) => d.id === docId);
    if (!doc) throw new Error(`документа ${docId} нет`);
    if (registry.byDoc(doc.id)?.handle) throw new Error(`${doc.title}: сессия уже идёт`);
    const resumeId = field(doc.data, 'resumeId');
    const input = validateCreateInput({ cwd: field(doc.data, 'cwd'), addDirs: strings(doc.data, 'addDirs'), agent: field(doc.data, 'agent'), ...(resumeId !== undefined && { resumeId }) });
    if (typeof input === 'string') throw new Error(`${doc.title}: данные вкладки не годятся (${input})`);
    return open({ ...input, ...choiceOf({ model: field(doc.data, 'model'), effort: field(doc.data, 'effort') }) }, {}, doc);
  }

  /**
   * Агент подхваченной сессии. После перезапуска хоста он может активироваться позже `sessions`: порядок задают его `optional`, и плагин,
   * ждущий `cyborg.sessions`, сдвигает агента за нас. Без ожидания такая сессия молчала бы до конца: ни состояния, ни уведомлений.
   */
  function whenAgent(agent: string, found: (provider: AgentProvider) => void): void {
    const find = (): AgentProvider | undefined => agents().find((p) => p.pluginId === agent);
    const now = find();
    if (now) return found(now);
    let done = false;
    const waiting = ctx.contracts.onChange('cyborg.agent', () => {
      const late = done ? undefined : find();
      if (!late) return;
      done = true;
      waiting.dispose();
      found(late);
    });
  }

  /**
   * Оставленные pty (хост плагина перезапущен или человек выключил плагин с «Оставить работать»): с активации идёт льготный срок ядра,
   * и не взятый через `attach` процесс по его концу завершается. Документ сессии помнит свой pty, по нему сессия возвращается на вкладку.
   */
  async function adopt(): Promise<void> {
    const [docs, left] = await Promise.all([ctx.documents.list(), pty.list()]);
    for (const info of left) {
      const doc = docs.find((d) => field(d.data, 'pty') === `${info.id}:${String(info.pid)}`);
      const sessionId = field(doc?.data, 'sessionId');
      const agent = field(doc?.data, 'agent');
      const cwd = field(doc?.data, 'cwd');
      if (doc === undefined || sessionId === undefined || agent === undefined || cwd === undefined || registry.get(sessionId)) continue;
      const handle = await pty.attach(info.id);
      const addDirs = strings(doc.data, 'addDirs');
      const resumeId = field(doc.data, 'resumeId');
      const project = field(doc.data, 'project');
      const tab: Tab = { sessionId, doc: doc.id, title: doc.title, agent, dirs: [cwd, ...addDirs], ...(project !== undefined && { project }), ...(resumeId !== undefined && { resumeId }), handle };
      registry.add(tab);
      const lineage = lineageIn(doc.data);
      hooks?.attach(tab, lineage, true);
      let provider: AgentProvider | undefined;
      const watching = track(tab, handle, () => provider, { agent, sessionId, pty: `${info.id}:${String(info.pid)}`, cwd, addDirs, lineage, ...(project !== undefined && { project }), ...(resumeId !== undefined && { resumeId }), ...choiceOf({ model: field(doc?.data, 'model'), effort: field(doc?.data, 'effort') }) });
      ctx.log(`${doc.title}: подхвачена оставленная сессия, pid ${String(handle.pid)}`);
      whenAgent(agent, (found) => {
        provider = found;
        void found.impl.facts().then(watching, (error: unknown) => ctx.log(`${agent}: факты подхваченной сессии - ${String(error)}`, 'warn'));
      });
    }
  }

  return { agents, open: (input, options) => open(input, options), choices, restore, present, confirmPrelaunch, adopt };
}
