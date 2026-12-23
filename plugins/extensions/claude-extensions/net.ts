// Запросы хабов через шлюз ядра. Ядро само переадресаций не идёт, поэтому каждый переход здесь проверяется так же, как первый адрес, а право `net` ядро сверяет на каждом.
// Каждый запрос идёт с `publicOnly`: куда ведёт имя, видит только ядро, и локальный адрес оно отклоняет и у хоста из настройки.

import type { PluginOs } from '@cyborg-harness/contracts';
import { hostProblem, LOCAL_ADDRESS } from './address.ts';
import { codeOf } from './extensions-read.ts';
import type { Fetch } from './hubs.ts';

const MAX_REDIRECTS = 5;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
/** Причина отказа шлюза, когда имя разрешилось в локальный или частный адрес: хост при этом разрешён, и совет про настройку был бы неверен. */
const RESOLVED_LOCAL = /адрес \S+ локальный/;

export function gatewayFetch(net: NonNullable<PluginOs['net']>): Fetch {
  return async (start, init) => {
    let url = start;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const target = new URL(url);
      const problem = hostProblem(target.hostname);
      if (problem) throw new Error(problem);
      let response;
      try {
        response = await net.fetch(url, { publicOnly: true, timeoutMs: init.timeoutMs, ...(init.headers ? { headers: init.headers } : {}) });
      } catch (error) {
        const code = codeOf(error);
        if (code === 'Timeout') throw Object.assign(new Error('не ответил вовремя'), { name: 'TimeoutError' });
        if (code === 'PermissionDenied' && RESOLVED_LOCAL.test((error as Error).message)) throw new Error(LOCAL_ADDRESS);
        if (code === 'PermissionDenied') throw new Error(`хост ${target.host} не разрешён: добавьте его в настройку hubHosts плагина claude-extensions в файле настроек пользователя`);
        throw error;
      }
      const location = response.headers['location'];
      if (!REDIRECTS.has(response.status) || !location) {
        return { ok: response.status >= 200 && response.status < 300, status: response.status, url, body: new Response(response.body).body };
      }
      url = new URL(location, url).href;
      // Не на https не переходим вовсе: причину по адресу назовёт получатель.
      if (!url.startsWith('https://')) return { ok: false, status: response.status, url, body: null };
    }
    throw new Error('слишком много переадресаций');
  };
}
