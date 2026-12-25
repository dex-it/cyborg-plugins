import type { Disposable, PluginModule, SessionEvent } from '@cyborg-harness/contracts';
import type { NotificationsSwitch, SessionOutcomeNotices } from './contracts.ts';
import { validateNotifyArgs } from './notify-args.ts';

export const OPEN_COMMAND = 'session-notifications.open';
export const TOGGLE_COMMAND = 'session-notifications.toggle';

// Решение «показывать ли» живёт здесь, а не в ядре. Событие «ждёт» при окне без фокуса - одно уведомление на сессию;
// новая работа сессии, её выход или выключение уведомлений снимают его; клик поднимает окно (ядро) и запускает команду плагина,
// а та открывает вкладку сессии (cyborg.sessions.reveal, если поставщик его даёт).
const plugin: PluginModule = {
  state: { defaults: { enabled: true } },
  activate(ctx) {
    // Права notify нет в манифесте или ядро её не выдало: ctx.os.notify тогда нет совсем, и плагин честно говорит, что показывать нечем.
    if (!ctx.os.notify) ctx.log('нет права notify: уведомления не показываются', 'warn');

    // Выключатель (FR-10006): по умолчанию включён; значение живёт в разделе state и переживает перезапуск.
    // Недоступное хранилище не отключает плагин: выбор действует до выгрузки, запись не удалась - строка в журнале.
    const stored = (value: Record<string, unknown>): boolean => value.enabled !== false;
    let enabled = stored(ctx.state?.get() ?? {});
    ctx.subscriptions.add(
      ctx.state?.onChange((value) => {
        enabled = stored(value);
        if (!enabled) void closeAll();
      }) ?? { dispose: () => undefined },
    );

    // onFocusChange сообщает только перемены, начальное состояние даёт focused(): сначала подписка, потом вопрос, чтобы перемена между ними не потерялась.
    // Ответ старше перемены, пришедшей раньше него, не затирает её.
    let focused = true;
    let changed = false;
    ctx.window.onFocusChange((now) => {
      changed = true;
      focused = now;
      // Окно вернулось: вкладку, оставленную на виду, человек открыл.
      if (now) opened();
    });
    void ctx.window
      .focused()
      .then((now) => {
        if (!changed) focused = now;
      })
      .catch((e: unknown) => ctx.log(`фокус окна неизвестен, считаю окно активным: ${String(e)}`, 'warn'));

    // id уведомления ядра по сессии; уведомление у сессии одно, новое событие «ждёт» заменяет прежнее.
    const live = new Map<string, string>();
    // Сессии, о которых показан итог: «ждёт» после её Stop и работа после report_done заменили бы или сняли его раньше, чем человек увидел.
    const reports = new Set<string>();
    // Итоги без вкладки: ключи, не пересекающиеся с id сессий.
    let loose = 0;
    // События одной очередью: «ждёт» и сразу за ним «работает» не должны разминуться на асинхронном show.
    let queue: Promise<void> = Promise.resolve();

    const unnotify = async (sessionId: string) => {
      const id = live.get(sessionId);
      if (id === undefined) return;
      live.delete(sessionId);
      reports.delete(sessionId);
      await ctx.os.notify?.close(id);
    };
    const sessionsOf = () => ctx.contracts.get('cyborg.sessions', 1);
    const onScreen = async (sessionId: string): Promise<boolean> => {
      const sessions = sessionsOf();
      return typeof sessions?.active !== 'function' || (await sessions.active()) === sessionId;
    };
    // FR-10006: уведомление гаснет, когда сессию открыли, то есть её вкладка стала активной в окне в фокусе.
    const opened = () => {
      queue = queue
        .then(async () => {
          const sessions = sessionsOf();
          if (!focused || typeof sessions?.active !== 'function') return;
          const id = await sessions.active();
          if (id !== null) await unnotify(id);
        })
        .catch((e: unknown) => ctx.log(`уведомление открытой вкладки не снято: ${String(e)}`, 'warn'));
    };
    // Выключение гасит показанные (в ai-cyborg их гасил главный процесс, получив notifications:state false).
    const closeAll = () => {
      queue = queue.then(() => Promise.all([...live.keys()].map(unnotify)).then(() => undefined)).catch((e: unknown) => ctx.log(`уведомления не сняты: ${String(e)}`, 'warn'));
      return queue;
    };
    const handle = async (event: SessionEvent) => {
      const { change } = event;
      switch (change.type) {
        case 'waiting': {
          if (!enabled || reports.has(event.sessionId)) return;
          // FR-10006: молчим только об активной вкладке окна в фокусе. Поставщик без `active` (старше 1.4) не говорит, какая вкладка на виду: тогда молчим обо всех.
          if (focused && (await onScreen(event.sessionId))) {
            ctx.log(`${event.title}: окно в фокусе, вкладка на виду, уведомление не нужно`);
            return;
          }
          const notify = ctx.os.notify;
          if (!notify) {
            ctx.log(`${event.title}: ждёт, но показывать нечем`);
            return;
          }
          const args = validateNotifyArgs(event.sessionId, event.title, change.reason);
          if (!args) {
            ctx.log('событие «ждёт» с недопустимыми аргументами уведомления отброшено', 'warn');
            return;
          }
          await unnotify(args.sessionId);
          live.set(args.sessionId, await notify.show(args.title, args.body, { onClick: { command: OPEN_COMMAND, args: [args.sessionId] } }));
          return;
        }
        case 'activity':
          if (!reports.has(event.sessionId)) await unnotify(event.sessionId);
          return;
        case 'exit':
          await unnotify(event.sessionId);
          return;
        case 'cwd':
          return;
      }
    };
    const onEvent = (event: SessionEvent) => {
      queue = queue.then(() => handle(event)).catch((e: unknown) => ctx.log(`${event.title}: уведомление не показано - ${String(e)}`, 'warn'));
    };

    let subscription: Disposable | undefined;
    let activeSubscription: Disposable | undefined;
    const leave = () => {
      subscription?.dispose();
      activeSubscription?.dispose();
      subscription = activeSubscription = undefined;
    };
    const join = async () => {
      leave();
      const sessions = sessionsOf();
      if (!sessions) return;
      subscription = await sessions.onChange(onEvent);
      if (typeof sessions.onActive === 'function') activeSubscription = await sessions.onActive(() => opened());
      ctx.log('подписан на cyborg.sessions');
    };
    // Поставщик sessions может уйти и вернуться (перезапуск хоста): подписка тогда снята ядром, берём заново.
    const rejoin = () => void join().catch((e: unknown) => ctx.log(`подписка на cyborg.sessions: ${String(e)}`, 'warn'));
    ctx.contracts.onChange('cyborg.sessions', rejoin);
    rejoin();

    const enqueue = (what: string, work: () => Promise<void>) => {
      queue = queue.then(work).catch((e: unknown) => ctx.log(`${what} - ${String(e)}`, 'warn'));
      return queue;
    };
    const outcomes: SessionOutcomeNotices = {
      show: (sessionId, title, body) =>
        enqueue(`${title}: итог не показан`, async () => {
          if (!enabled || (sessionId !== null && focused && (await onScreen(sessionId)))) return;
          const notify = ctx.os.notify;
          if (!notify) {
            ctx.log(`${title}: итог показывать нечем`, 'warn');
            return;
          }
          const key = sessionId ?? `\0${String(++loose)}`;
          const args = validateNotifyArgs(key, title, body);
          if (!args) return;
          await unnotify(key);
          live.set(key, await notify.show(args.title, args.body, sessionId === null ? undefined : { onClick: { command: OPEN_COMMAND, args: [sessionId] } }));
          reports.add(key);
        }),
      dismiss: (sessionId) =>
        enqueue('уведомление об итоге не снято', async () => {
          if (reports.has(sessionId)) await unnotify(sessionId);
        }),
    };
    ctx.subscriptions.add(ctx.contracts.provide('session-notifications.outcome', '1.0', outcomes));
    const provider: NotificationsSwitch = { isOn: async () => enabled };
    ctx.contracts.provide('session-notifications.switch', '1.0', provider);

    // Без аргумента переключает (пункт меню), с аргументом задаёт значение (как событие notifications:toggle с новым состоянием у ai-cyborg).
    ctx.commands.register(TOGGLE_COMMAND, async (value) => {
      enabled = typeof value === 'boolean' ? value : !enabled;
      ctx.log(enabled ? 'уведомления включены' : 'уведомления выключены');
      if (!enabled) await closeAll();
      try {
        await ctx.state?.set('workspace', { enabled });
      } catch (e) {
        ctx.log(`выбор не сохранён, действует до выгрузки: ${String(e)}`, 'warn');
      }
      return enabled;
    });
    ctx.commands.register(OPEN_COMMAND, async (sessionId) => {
      if (typeof sessionId !== 'string') return;
      // Ядро закрыло уведомление клика само.
      live.delete(sessionId);
      reports.delete(sessionId);
      // reveal появился в cyborg.sessions 1.1: поставщик прежней версии члена не даёт, и клик тогда только поднимает окно.
      const sessions = ctx.contracts.get('cyborg.sessions', 1);
      if (typeof sessions?.reveal !== 'function') {
        ctx.log(`сессия ${sessionId}: вкладку открыть нечем (sessions без reveal)`, 'warn');
        return;
      }
      await sessions.reveal(sessionId);
      ctx.log(`открыта сессия ${sessionId}`);
    });
    return { dispose: leave };
  },
};

export default plugin;
