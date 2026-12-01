import type { PluginContext } from '@cyborg-harness/contracts';
import type { SessionBindingKind, SessionCreateRequest, SessionsV12 } from '@cyborg-plugins/contracts';
import { validateCreateInput, validateLabelsPatch, validateSessionId } from './args.ts';
import type { Input } from './input.ts';
import type { Launcher } from './launcher.ts';
import type { Registry } from './registry.ts';

/** Версия контракта: 1.1 - `onChange`, `reveal`; 1.2 добавляет `create`, `send`, `paste`, метки (`labels`, `setLabels`, `find`) и `uses`; 1.3 - `adoptRemote` (M-05); 1.4 - `list`, `active`, `onActive` (M-05d, FR-17006). */
export const CONTRACT_VERSION = '1.4';

/** Что приходит от чужого плагина, проверяется: типы через границу плагинов не гарантированы. */
export function createContract(
  ctx: PluginContext,
  registry: Registry,
  launcher: Launcher,
  input: Input,
  remoteOf: (sessionId: string) => { readonly sid: string; readonly roots?: readonly string[] } | undefined = () => undefined,
): SessionsV12 {
  const idOf = (value: unknown): string => {
    const id = validateSessionId(value);
    if (id === null) throw new Error('id сессии не годится');
    return id;
  };
  const kindOf = (value: unknown): SessionBindingKind => {
    if (value !== 'task' && value !== 'mr') throw new Error('вид привязки: task или mr');
    return value;
  };
  return {
    onChange: (listener) => registry.onChange(listener),
    async reveal(sessionId) {
      const tab = registry.get(idOf(sessionId));
      if (!tab) throw new Error(`нет сессии ${String(sessionId)}: вкладки нет`);
      await ctx.documents.reveal(tab.doc);
    },
    async create(request: SessionCreateRequest) {
      const parsed = validateCreateInput(request);
      if (typeof parsed === 'string') throw new Error(parsed);
      const labels = (request as { labels?: unknown }).labels;
      let patch;
      if (labels !== undefined) {
        patch = validateLabelsPatch(labels);
        if (typeof patch === 'string') throw new Error(`labels: ${patch}`);
      }
      const { sessionId, title } = await launcher.open(parsed, patch ? { labels: patch } : {});
      return { sessionId, title };
    },
    send: (sessionId, text) => input.send(sessionId, text),
    paste: (sessionId, text, options) => input.paste(sessionId, text, options?.submit === true),
    labels: (sessionId) => Promise.resolve(registry.labels(idOf(sessionId))),
    setLabels(sessionId, patch) {
      const parsed = validateLabelsPatch(patch);
      if (typeof parsed === 'string') return Promise.reject(new Error(parsed));
      return Promise.resolve(registry.setLabels(idOf(sessionId), parsed));
    },
    find: (kind, key) => Promise.resolve(typeof key === 'string' ? registry.find(kindOf(kind), key) : null),
    // Вкладки этого запуска в порядке открытия: удалённая (привязана `adoptRemote`) несёт `remote`: сессию на хосте и каталоги клонов, которые сообщил `remote-sessions`.
    list: () =>
      Promise.resolve(
        registry.all().map((tab) => {
          const far = remoteOf(tab.sessionId);
          return {
            id: tab.sessionId,
            title: tab.title,
            cwd: tab.dirs[0] ?? '',
            ...(far !== undefined && {
              remote: { resumeId: far.sid, roots: [...(far.roots ?? [])] },
            }),
          };
        }),
      ),
    active: () => Promise.resolve(registry.active()),
    onActive: (listener) => registry.onActive(listener),
    uses: (root) => Promise.resolve(typeof root === 'string' && registry.uses(root)),
  };
}
