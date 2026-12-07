// Перенос части test/term-modes.test.ts ai-cyborg: правый клик в удалённой сессии. Узел терминала здесь - `EventTarget`.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bindRemotePaste, remoteTab, RemotePaste } from '../ui/remote-paste.ts';

describe('вставка правым кликом в удалённой сессии', () => {
  it('без выделения правый клик вставляет', () => {
    assert.equal(new RemotePaste().rightClick(true), true);
  });

  it('после выделения правый клик копирует и не вставляет, следующий вставляет', () => {
    const paste = new RemotePaste();
    paste.copied();
    assert.equal(paste.rightClick(true), false);
    assert.equal(paste.rightClick(true), true);
  });

  it('левый клик снял выделение - правый снова вставляет', () => {
    const paste = new RemotePaste();
    paste.copied();
    paste.reset();
    assert.equal(paste.rightClick(true), true);
  });

  it('программа мышь не слушает - вставку делает не Cyborg', () => {
    assert.equal(new RemotePaste().rightClick(false), false);
  });

  it('слушатели узла: contextmenu вставляет, левая кнопка снимает выделение, прочие - нет; после отмены узел молчит', () => {
    const host = new EventTarget();
    const paste = new RemotePaste();
    const gone = new AbortController();
    let pasted = 0;
    bindRemotePaste(host, paste, () => true, () => void pasted++, gone.signal);
    const down = (button: number): void => void host.dispatchEvent(Object.assign(new Event('mousedown'), { button }));
    const menu = (): void => void host.dispatchEvent(new Event('contextmenu'));
    menu();
    assert.equal(pasted, 1);
    paste.copied();
    down(2);
    menu();
    assert.equal(pasted, 1, 'правая кнопка выделение не снимает');
    paste.copied();
    down(0);
    menu();
    assert.equal(pasted, 2);
    gone.abort();
    menu();
    assert.equal(pasted, 2);
  });

  it('удалённая вкладка - только агент remote-sessions', () => {
    assert.equal(remoteTab('remote-sessions'), true);
    assert.equal(remoteTab('claude-code'), false);
  });
});
