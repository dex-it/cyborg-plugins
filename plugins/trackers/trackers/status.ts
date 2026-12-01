import type { TrackersEnv } from './env.ts';
import { OFF } from './settings.ts';

/** Каналы ai-cyborg и команды этой части; проверяется тестом. */
export const CHANNELS = { 'trackers:status': 'trackers.status' } as const;

/** Вход, источники проекта и состояние пула (`trackers:status` и диагностика). */
export function activateStatus(env: TrackersEnv): void {
  const { service, pool, reg } = env;
  reg('trackers.status', () => service.status());
  // Источники проекта по remote его репозиториев: для проверки и для видов, которым нужен перечень без выборки.
  reg('trackers.sources', async (projectId) => {
    const r = await service.resolveSources(String(projectId));
    return { enabled: r.enabled, sources: [...r.sources.values()], blocked: [...r.blocked.values()], errors: r.preErrors };
  });
  reg('trackers.stats', () => ({ limit: pool.limit, running: pool.running, queued: pool.queued, peak: pool.peak, off: OFF }));
}
