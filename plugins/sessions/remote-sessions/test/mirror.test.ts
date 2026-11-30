// Сборка зеркала настройки Claude (FR-17017): перенос тестов «зеркало настройки Claude: сборка в Cyborg» из test/remote-config.test.ts ai-cyborg с теми же утверждениями
// (файловая система - не `node:fs` напрямую, а как её видит плагин: `readText`, `list`, `stat`, `realpath`; здесь она на настоящем каталоге), плюс то, чего в ai-cyborg нет:
// токены MCP-серверов не выходят из сборки, двоичный файл не отправляется, выбор человека.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildMirror, chosen, marketplaceUrl, MIRROR_MAX_BYTES, NO_CONSENT, previewOf, type ClaudeMirror, type MirrorFs } from '../mirror.ts';

function tmp(t: { after: (fn: () => void) => void }): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cyborg-mc-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function put(file: string, content: string | object | Buffer, mode = 0o644): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content), { mode });
}

/** Файлы так, как их отдаёт шлюз ядра плагину (без прав и режимов). */
const nodeFs: MirrorFs = {
  readText: (p) => fsp.readFile(p, 'utf8'),
  list: async (p) => (await fsp.readdir(p, { withFileTypes: true })).map((e) => ({ name: e.name, kind: e.isDirectory() ? 'dir' : e.isFile() ? 'file' : e.isSymbolicLink() ? 'link' : 'other' })),
  stat: async (p) => {
    const s = await fsp.stat(p);
    return { kind: s.isDirectory() ? 'dir' : s.isFile() ? 'file' : 'other', size: s.size, mtimeMs: s.mtimeMs };
  },
  realpath: (p) => fsp.realpath(p),
};

/** Локальная настройка оператора: хук с абсолютным HOME, локальный и github-маркетплейсы, сервер MCP с токеном. */
function localClaude(home: string) {
  const configDir = path.join(home, '.claude');
  put(path.join(configDir, 'CLAUDE.md'), '# правила\n');
  put(path.join(configDir, 'settings.json'), {
    env: { FOO: 'bar', TOOLS: `${home}/tools` },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: `${home}/.claude/hooks/stop.sh --x` }] }] },
    statusLine: { type: 'command', command: `bash ${home}/.claude/bin/line.sh` },
    enabledPlugins: { 'a@gh': true, 'b@loc': true, 'c@gh': false },
    extraKnownMarketplaces: { loc: { source: { source: 'directory', path: '/w/loc' } } },
    model: 'opus',
  });
  put(path.join(configDir, 'plugins', 'known_marketplaces.json'), {
    gh: { source: { source: 'github', repo: 'org/market', ref: 'v2' }, installLocation: '/x' },
    loc: { source: { source: 'directory', path: '/w/loc' }, installLocation: '/w/loc' },
  });
  put(path.join(configDir, 'hooks', 'stop.sh'), '#!/bin/sh\n', 0o755);
  put(path.join(configDir, 'skills', 'x', 'SKILL.md'), 'skill');
  put(path.join(configDir, 'skills', 'x', 'node_modules', 'junk.js'), 'junk');
  put(path.join(configDir, 'projects', 'p', 'memory', 'MEMORY.md'), 'не зеркалится');
  put(path.join(home, '.claude.json'), {
    mcpServers: {
      jira: { command: `${home}/.local/bin/jira-mcp`, args: [`${home}/cfg.json`, '--v'], env: { JIRA_TOKEN: 'SECRET-J' } },
      web: { type: 'http', url: 'https://mcp.example.com', headers: { Authorization: 'Bearer SECRET-W' } },
      cyborg: { type: 'http', url: 'http://127.0.0.1:1/mcp' },
    },
  });
  return { home, configDir, claudeJson: path.join(home, '.claude.json') };
}

const build = (paths: ReturnType<typeof localClaude>): Promise<ClaudeMirror> => buildMirror(nodeFs, paths);
const fileOf = (m: ClaudeMirror, rel: string) => m.files.find((f) => f.rel === rel);
const textOf = (m: ClaudeMirror, rel: string) => Buffer.from(fileOf(m, rel)!.b64, 'base64').toString('utf8');

describe('зеркало настройки Claude: сборка в Cyborg (FR-17017)', () => {
  it('файлы ~/.claude без служебных каталогов, хуки от $HOME, без env и плагинов локального маркетплейса', async (t) => {
    const paths = localClaude(tmp(t));
    const m = await build(paths);
    assert.deepEqual(m.files.map((f) => f.rel).sort(), ['CLAUDE.md', 'hooks/stop.sh', 'settings.json', 'skills/x/SKILL.md']);
    assert.equal(fileOf(m, 'hooks/stop.sh')!.mode, 0o755);
    assert.equal(fileOf(m, 'CLAUDE.md')!.mode, 0o644);
    const settings = JSON.parse(textOf(m, 'settings.json'));
    assert.equal(settings.hooks.Stop[0].hooks[0].command, '$HOME/.claude/hooks/stop.sh --x');
    assert.equal(settings.statusLine.command, 'bash $HOME/.claude/bin/line.sh');
    assert.equal('env' in settings, false);
    assert.deepEqual(settings.enabledPlugins, { 'a@gh': true, 'c@gh': false });
    assert.deepEqual(settings.extraKnownMarketplaces, {});
    assert.equal(settings.model, 'opus');
    assert.deepEqual(m.marketplaces, [{ name: 'gh', source: 'org/market#v2' }]);
    assert.deepEqual(m.plugins, ['a@gh']);
    assert.deepEqual(m.env, { FOO: 'bar', TOOLS: '~/tools' });
    assert.deepEqual(Object.keys(m.mcp).sort(), ['jira', 'web']);
    assert.equal(m.mcp.jira!.command, '~/.local/bin/jira-mcp');
    assert.deepEqual(m.mcp.jira!.args, ['~/cfg.json', '--v']);
    assert.match(m.skipped.join('\n'), /плагин b@loc: маркетплейс loc/);
  });

  it('хэш стабилен, не зависит от env и серверов MCP, меняется с файлом', async (t) => {
    const paths = localClaude(tmp(t));
    const a = (await build(paths)).hash;
    assert.equal((await build(paths)).hash, a);
    const s = JSON.parse(fs.readFileSync(path.join(paths.configDir, 'settings.json'), 'utf8'));
    s.env.FOO = 'другой';
    put(path.join(paths.configDir, 'settings.json'), s);
    put(paths.claudeJson, { mcpServers: {} });
    assert.equal((await build(paths)).hash, a);
    put(path.join(paths.configDir, 'skills', 'x', 'SKILL.md'), 'skill 2');
    assert.notEqual((await build(paths)).hash, a);
  });

  it('сверх предела файлы не идут, заметка называет предел; без настройки зеркало пустое', async (t) => {
    const paths = localClaude(tmp(t));
    put(path.join(paths.configDir, 'commands', 'big.md'), Buffer.alloc(MIRROR_MAX_BYTES + 1, 97));
    const m = await build(paths);
    assert.equal(fileOf(m, 'commands/big.md'), undefined);
    assert.equal(fileOf(m, 'skills/x/SKILL.md'), undefined, 'после предела обход дальше не идёт');
    assert.match(m.skipped.join('\n'), /больше 20 МиБ/);
    const empty = tmp(t);
    const e = await buildMirror(nodeFs, { home: empty, configDir: path.join(empty, '.claude'), claudeJson: path.join(empty, '.claude.json') });
    assert.deepEqual([e.files, e.plugins, e.marketplaces, e.mcp, e.env], [[], [], [], {}, {}]);
  });

  it('адрес маркетплейса github - https', () => {
    assert.equal(marketplaceUrl('org/market#v2'), 'https://github.com/org/market.git');
    assert.equal(marketplaceUrl('https://gl.example.com/a/m.git#main'), 'https://gl.example.com/a/m.git');
  });

  // НОВОЕ относительно ai-cyborg: токены и права.
  it('токены не выходят из сборки: env и headers серверов MCP отброшены, .credentials.json и память проекта не читаются, двоичный файл не отправляется', async (t) => {
    const paths = localClaude(tmp(t));
    put(path.join(paths.configDir, '.credentials.json'), { token: 'SECRET-C' });
    put(path.join(paths.configDir, 'skills', 'x', 'logo.bin'), Buffer.from([0xff, 0xfe, 0x00, 0x80]));
    const m = await build(paths);
    const dump = JSON.stringify(m);
    for (const secret of ['SECRET-J', 'SECRET-W', 'SECRET-C', 'не зеркалится']) assert.equal(dump.includes(secret), false, secret);
    assert.equal('env' in m.mcp.jira!, false);
    assert.equal('headers' in m.mcp.web!, false);
    assert.equal(fileOf(m, 'skills/x/logo.bin'), undefined);
    assert.match(m.skipped.join('\n'), /skills\/x\/logo\.bin: двоичный/);
    assert.equal(m.files.some((f) => f.rel.startsWith('projects/') || f.rel.includes('credentials')), false);
  });

  it('выбор человека: по умолчанию env и серверы MCP не уходят; уходит только отмеченное; окно показывает размеры и то, что отмечено', async (t) => {
    const m = await build(localClaude(tmp(t)));
    assert.deepEqual(chosen(m, NO_CONSENT), { env: {}, mcp: {} });
    const some = chosen(m, { enabled: true, mcp: ['web'], env: ['FOO'] });
    assert.deepEqual(Object.keys(some.mcp), ['web']);
    assert.deepEqual(some.env, { FOO: 'bar' });
    const p = previewOf(m, { enabled: true, mcp: ['web'], env: [] });
    assert.equal(p.seen, m.hash);
    assert.equal(p.files.find((f) => f.rel === 'CLAUDE.md')?.size, new TextEncoder().encode('# правила\n').length);
    assert.deepEqual(p.mcp.map((s) => [s.name, s.selected]), [['jira', false], ['web', true]]);
    assert.deepEqual(p.env.map((e) => e.selected), [false, false]);
  });
});
