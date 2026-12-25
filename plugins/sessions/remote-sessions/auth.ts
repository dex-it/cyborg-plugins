// Доступы агента на хосте: порт src/main/remote/auth.ts ai-cyborg. Токены gh и glab оператора берутся на каждый запуск и пробуждение,
// уходят демону в stdin ssh (не в аргументы) и живут только в памяти демона и окружении процессов сессии.
import type { GitCred } from './protocol.ts';

/** Переменные, чей токен gh и glab отдают за любой хост: при сборе доступов они снимаются, токен получает только хост, для которого он выдан. */
export const HOST_AGNOSTIC_TOKEN_ENV = ['GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN'] as const;

/** Переменные токена github.com. gh отдаёт их не только этому хосту, поэтому для остальных хостов они тоже снимаются. */
export const GITHUB_COM_TOKEN_ENV = ['GH_TOKEN', 'GITHUB_TOKEN'] as const;

/** gh и glab: `ctx.os.process.run` с правилами манифеста (`auth token`, `config get token`), код выхода и вывод; `unset` - переменные, которые вызов получает пустыми. */
export type CliRunner = (cmd: 'gh' | 'glab', args: string[], unset: readonly string[]) => Promise<{ code: number | null; stdout: string }>;

const unsetFor = (cmd: 'gh' | 'glab', host: string): readonly string[] => (cmd === 'gh' && host !== 'github.com' ? [...HOST_AGNOSTIC_TOKEN_ENV, ...GITHUB_COM_TOKEN_ENV] : HOST_AGNOSTIC_TOKEN_ENV);

const TOKEN = /^[\x21-\x7e]{1,4096}$/;
const SEGMENT = /^[A-Za-z0-9._-]+$/;
const HOST = /^[a-z0-9][a-z0-9.-]*$/;

/** Хост и путь репозитория из адреса origin (http, https, ssh, git, scp-форма); не разобрался - null. Порт parseRemote (src/main/trackers.ts). */
export function parseRemote(url: string): { host: string; path: string } | null {
  const text = url.trim();
  let host: string;
  let rawPath: string;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(text);
  if (scheme) {
    if (!['http', 'https', 'ssh', 'git'].includes((scheme[1] ?? '').toLowerCase())) return null;
    host = scheme[2] ?? '';
    rawPath = scheme[3] ?? '';
  } else {
    if (text.includes('://')) return null;
    const scp = /^(?:[^@/\s]+@)?([^/:\s]+):(.+)$/.exec(text);
    if (!scp) return null;
    host = scp[1] ?? '';
    rawPath = scp[2] ?? '';
  }
  host = host.toLowerCase();
  if (!HOST.test(host)) return null;
  const segments = rawPath.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '').split('/');
  if (!segments.every((s) => SEGMENT.test(s) && s !== '.' && s !== '..')) return null;
  return { host, path: segments.join('/') };
}

/** Запрос токена хоста: имя хоста идёт последним аргументом и задаёт, какие переменные снимаются. */
const tokenOf = async (run: CliRunner, cmd: 'gh' | 'glab', host: string): Promise<string> => {
  const args = cmd === 'gh' ? ['auth', 'token', '--hostname', host] : ['config', 'get', 'token', '--host', host];
  const res = await run(cmd, args, unsetFor(cmd, host)).catch(() => ({ code: 1, stdout: '' }));
  const token = res.code === 0 ? res.stdout.trim() : '';
  return TOKEN.test(token) ? token : '';
};

/** Хост, которого не бывает: gh и glab отвечают за него тем же, чем за любой хост без записи. */
const NO_SUCH_HOST = 'cyborg-no-such-host.invalid';

/** Токены хостингов origin проекта у gh и glab оператора, по запросу на каждый запуск; хост без токена пропускается - его клон идёт ключами хоста. */
export async function collectGitAuth(urls: string[], run: CliRunner): Promise<GitCred[]> {
  const hosts = [...new Set(urls.map((u) => parseRemote(u)?.host).filter((h): h is string => !!h))];
  const creds: GitCred[] = [];
  let fallback: Promise<string> | undefined;
  let ghFallback: Promise<string> | undefined;
  for (const host of hosts) {
    if (host === 'github.com') {
      const token = await tokenOf(run, 'gh', host);
      if (token) creds.push({ kind: 'github', host, token });
      continue;
    }
    // Короткий -h в новых glab (1.80, 1.130) - справка с кодом 0, а не хост.
    let gitlab = await tokenOf(run, 'glab', host);
    // Для хоста без записи glab отдаёт корневой токен конфигурации: он не входил на этот хост и не должен ему уходить.
    if (gitlab) {
      fallback ??= tokenOf(run, 'glab', NO_SUCH_HOST);
      if (gitlab === (await fallback)) gitlab = '';
    }
    if (gitlab) {
      creds.push({ kind: 'gitlab', host, token: gitlab });
      continue;
    }
    let enterprise = await tokenOf(run, 'gh', host);
    if (enterprise) {
      ghFallback ??= tokenOf(run, 'gh', NO_SUCH_HOST);
      if (enterprise === (await ghFallback)) enterprise = '';
    }
    if (enterprise) creds.push({ kind: 'github', host, token: enterprise });
  }
  return creds;
}
