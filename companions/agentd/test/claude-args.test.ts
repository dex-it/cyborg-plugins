// Перенос test/remote-tools.test.ts ai-cyborg, блок «аргументы claude»: код аргументов удалённой сессии живёт в демоне.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { claudeArgs, REMOTE_SYSTEM_PROMPT, remoteSystemPrompt, SESSION_PROMPT } from '../src/main/claude-args';

describe('аргументы claude', () => {
  it('удалённая сессия получает свой системный промпт, локальная - прежний', () => {
    assert.ok(claudeArgs(['/x']).includes(SESSION_PROMPT));
    assert.ok(!claudeArgs(['/x']).includes(REMOTE_SYSTEM_PROMPT));
    const remote = claudeArgs(['/x'], 'задание', undefined, REMOTE_SYSTEM_PROMPT);
    assert.ok(remote.includes(REMOTE_SYSTEM_PROMPT) && !remote.includes(SESSION_PROMPT));
    assert.match(REMOTE_SYSTEM_PROMPT, /report_done/);
  });

  it('промпт удалённой сессии называет остальные репозитории адресом и каталогом; без адресов - прежний', () => {
    const prompt = remoteSystemPrompt([{ name: 'b', path: '/w/s/b', url: 'git@h:o/b.git' }]);
    assert.ok(prompt.startsWith(REMOTE_SYSTEM_PROMPT));
    assert.ok(prompt.includes("b: git clone -- 'git@h:o/b.git' '/w/s/b'"));
    assert.ok(remoteSystemPrompt([{ name: 'b', path: '/w/s/my repo', url: 'u' }]).includes("'/w/s/my repo'"), 'каталог с пробелом - одним словом оболочки');
    assert.equal(remoteSystemPrompt([]), REMOTE_SYSTEM_PROMPT);
    assert.equal(remoteSystemPrompt([{ name: 'b', path: '/w/s/b' }]), REMOTE_SYSTEM_PROMPT, 'запись сессии до ленивых клонов адресов не хранит');
  });
});
