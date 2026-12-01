// Разбор remote, ссылки на задачи и проверка аргументов команд: перенос из test/trackers.test.ts ai-cyborg (parseRemote, classifyRemote, parseGlabStatus, validateRef, validateSettings, validateOpenArgs).
// Меняются путь импорта и `noUncheckedIndexedAccess`; утверждения прежние.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseGlabStatus } from '../cli.ts';
import { classifyRemote, parseRemote, sourceKey, taskKey, taskUrl, validateOpenArgs, validateRef, validateSettings } from '../refs.ts';

const GLAB_STATUS = `gitlab.com
  x gitlab.com: api call failed: GET https://gitlab.com/api/v4/user: 401 {message: 401 Unauthorized}
  ✓ Git operations for gitlab.com configured to use ssh protocol.
  x No token provided
git.corp
  ✓ Logged in to git.corp as mmx003 (/home/mmx/.config/glab-cli/config.yml)
  ✓ Token: **************************
`;

describe('FR-1002: parseRemote', () => {
  it('разбирает https, ssh и scp-формы', () => {
    assert.deepEqual(parseRemote('https://github.com/o/r.git'), { host: 'github.com', path: 'o/r' });
    assert.deepEqual(parseRemote('https://user@GitHub.com:8443/o/r/'), { host: 'github.com', path: 'o/r' });
    assert.deepEqual(parseRemote('git@github.com:o/r.git'), { host: 'github.com', path: 'o/r' });
    assert.deepEqual(parseRemote('ssh://git@git.corp:2222/g/sub/p.git'), { host: 'git.corp', path: 'g/sub/p' });
  });
  it('отбрасывает локальные пути, file:// и небезопасные сегменты', () => {
    assert.equal(parseRemote('/srv/git/repo.git'), null);
    assert.equal(parseRemote('file:///srv/git/repo.git'), null);
    assert.equal(parseRemote('https://github.com/../etc'), null);
    assert.equal(parseRemote('https://github.com/o/r?x=1'), null);
  });
});

describe('FR-1002: classifyRemote', () => {
  const hosts = new Set(['git.corp']);
  it('GitHub - ровно owner/repo, любая форма хоста приводится к github.com', () => {
    assert.deepEqual(classifyRemote('ssh://git@ssh.github.com:443/o/r.git', hosts), { kind: 'github', host: 'github.com', path: 'o/r' });
    assert.equal(classifyRemote('https://github.com/o', hosts), null);
    assert.equal(classifyRemote('https://github.com/o/r/x', hosts), null);
  });
  it('GitLab - только хост, на который залогинен glab; вложенные группы допустимы', () => {
    assert.deepEqual(classifyRemote('git@git.corp:g/sub/p.git', hosts), { kind: 'gitlab', host: 'git.corp', path: 'g/sub/p' });
    assert.equal(classifyRemote('git@gitlab.com:g/p.git', hosts), null);
    assert.equal(classifyRemote('git@bitbucket.org:o/r.git', hosts), null);
    assert.equal(classifyRemote('git@gh-work:o/r.git', hosts), null);
  });
});

describe('ключи и адреса задач', () => {
  it('ключ задачи и источника приводит путь к нижнему регистру; адрес строится из проверенной ссылки', () => {
    const gh = { kind: 'github', host: 'github.com', path: 'Acme/Demo', number: 4 } as const;
    assert.equal(taskKey(gh), 'github:github.com/acme/demo#4');
    assert.equal(sourceKey(gh), 'github:github.com/acme/demo');
    assert.equal(taskUrl(gh), 'https://github.com/Acme/Demo/issues/4');
    assert.equal(taskUrl({ kind: 'gitlab', host: 'git.corp', path: 'g/s/p', number: 3 }), 'https://git.corp/g/s/p/-/issues/3');
  });
});

describe('FR-1007: parseGlabStatus', () => {
  it('блок на хост: вошёл с именем, без токена - не вошёл', () => {
    assert.deepEqual(parseGlabStatus(GLAB_STATUS), [
      { host: 'gitlab.com', auth: { state: 'logged-out' } },
      { host: 'git.corp', auth: { state: 'logged-in', user: 'mmx003' } },
    ]);
  });
  it('нераспознанный блок - ошибка, а не «не залогинен»', () => {
    const [host] = parseGlabStatus('git.corp\n  ? странно\n');
    assert.equal(host?.auth.state, 'error');
  });
  it('api call failed без 401 - ошибка с текстом', () => {
    const [host] = parseGlabStatus('git.corp\n  x git.corp: api call failed: dial tcp: no such host\n');
    assert.equal(host?.auth.state, 'error');
  });
});

describe('FR-1017: проверка аргументов команд', () => {
  const ref = { kind: 'github', host: 'github.com', path: 'o/r', number: 5 };
  it('validateRef принимает корректную ссылку', () => {
    assert.deepEqual(validateRef(ref), ref);
    assert.deepEqual(validateRef({ kind: 'gitlab', host: 'git.corp', path: 'g/s/p', number: 1 }), { kind: 'gitlab', host: 'git.corp', path: 'g/s/p', number: 1 });
  });
  it('validateRef отклоняет число строкой, обход пути, чужой хост GitHub, вид не из списка', () => {
    assert.equal(validateRef({ ...ref, number: '5' }), null);
    assert.equal(validateRef({ ...ref, number: 0 }), null);
    assert.equal(validateRef({ ...ref, number: 1.5 }), null);
    assert.equal(validateRef({ ...ref, path: '../../user' }), null);
    assert.equal(validateRef({ ...ref, host: 'evil.com' }), null);
    assert.equal(validateRef({ ...ref, kind: 'jira' }), null);
    assert.equal(validateRef({ ...ref, host: '-x' }), null);
    assert.equal(validateRef(null), null);
  });
  it('FR-1010: validateSettings принимает только два boolean', () => {
    assert.deepEqual(validateSettings({ github: true, gitlab: false, token: 'x' }), { github: true, gitlab: false });
    assert.equal(validateSettings({ github: 'yes', gitlab: false }), null);
    assert.equal(validateSettings({ github: true }), null);
  });
});

describe('FR-1025: validateOpenArgs', () => {
  const good = { kind: 'gitlab', host: 'git.corp', path: 'g/p', number: 3 };
  it('принимает проверенную ссылку и отбрасывает лишние поля', () => {
    assert.deepEqual(validateOpenArgs({ ...good, url: 'https://evil.com' }), good);
  });
  it('отклоняет неверный вид, хост, путь и номер', () => {
    for (const bad of [{ ...good, kind: 'bitbucket' }, { ...good, host: 'evil.com/x' }, { ...good, path: 'g/../p' }, { ...good, number: 0 }, { ...good, number: '3' }, { kind: 'github', host: 'git.corp', path: 'o/r', number: 1 }, null, 'x']) {
      assert.equal(validateOpenArgs(bad), null);
    }
  });
});
