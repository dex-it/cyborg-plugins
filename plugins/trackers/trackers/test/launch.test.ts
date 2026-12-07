// Свои кнопки запуска на карточках (FR-12013, ST-12012): кнопки после встроенных на трёх видах карточек, старт с промптом своей кнопки и прежними метками,
// негодная недоступна, открытая сессия - только «К сессии», без поставщика всё как прежде.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { LaunchState } from '@cyborg-plugins/contracts';
import { FakeElement } from '../../../sessions/remote-sessions/test/dom.ts';
import { buttonOf, fillPrompt } from '../prompts.ts';
import { validateMrStart } from '../mrs-model.ts';
import { activateLaunch, ownTemplate } from '../launch.ts';
import type { TrackersEnv } from '../env.ts';
import { activateJira, JIRA_START } from '../jira.ts';
import type { JiraService } from '../jira-service.ts';
import { NO_LAUNCH, ownButtons, readLaunch } from '../ui/launch.ts';

const STATE: LaunchState = {
  buttons: { mr: [{ label: 'Объясни MR', title: 'Объяснить {mr_url}' }, { label: 'Кривая', title: 'промпт начинается с «-»', bad: true }], task: [], jira: [] },
  hints: { 'mr.review': 'x'.repeat(3000) },
};

function fakeEnv(provider: object | undefined) {
  const commands = new Map<string, (...args: unknown[]) => unknown>();
  const posted: [string, unknown][] = [];
  const env = {
    ctx: {
      contracts: { get: () => provider },
      views: { channel: (view: string) => ({ post: async (message: unknown) => void posted.push([view, message]) }) },
      log: () => undefined,
    },
    reg: (name: string, handler: (...args: unknown[]) => unknown) => void commands.set(name, handler),
  } as unknown as TrackersEnv;
  return { env, commands, posted };
}

describe('набор своих кнопок запуска', () => {
  it('без плагина кнопок набор пуст, а своя кнопка не стартует с причиной', async () => {
    const { env, commands } = fakeEnv(undefined);
    activateLaunch(env);
    assert.deepEqual(await commands.get('trackers.launch.state')?.(), NO_LAUNCH);
    await assert.rejects(ownTemplate(env, 'mr', 'Объясни MR'), /нет плагина кнопок/);
  });

  it('набор поставщика отдан виду с укороченными подсказками; смена набора будит списки и карточку; отказ шаблона доходит как есть (AC-7)', async () => {
    let changed: () => void = () => undefined;
    const { env, commands, posted } = fakeEnv({
      state: async () => STATE,
      template: async () => {
        throw new Error('кнопка выключена');
      },
      onChange: async (listener: () => void) => ((changed = listener), { dispose: () => undefined }),
    });
    activateLaunch(env);
    const state = (await commands.get('trackers.launch.state')?.()) as LaunchState;
    assert.deepEqual(state.buttons, STATE.buttons);
    assert.equal(state.hints['mr.review']?.length, 500);
    changed();
    assert.deepEqual(posted.map(([view]) => view), ['tasks', 'mrs', 'status-card']);
    await assert.rejects(ownTemplate(env, 'mr', 'Объясни MR'), /кнопка выключена/);
  });

  it('подпись кнопки из аргумента команды: строка или ничего; не строка и пустая - отказ; старт MR несёт её дальше', () => {
    assert.equal(buttonOf({ button: 'Объясни' }), 'Объясни');
    assert.equal(buttonOf('DEX-12'), undefined);
    for (const button of ['', 7, 'x'.repeat(201)]) assert.throws(() => buttonOf({ button }), /подпись кнопки/);
    const mr = { kind: 'github', host: 'github.com', path: 'o/r', number: 7 };
    assert.equal(validateMrStart({ mr, intent: 'review', button: 'Объясни' })?.button, 'Объясни');
    assert.equal('button' in (validateMrStart({ mr, intent: 'review' }) as object), false);
    assert.equal(fillPrompt('Объясни {jira_key}', { jira_key: 'DEX-12' }), 'Объясни DEX-12', 'ST-12012 AC-1');
  });

  it('кнопки места: негодная недоступна и называет причину (AC-5); без репозитория недоступны все; нажатие отдаёт подпись', async () => {
    Object.defineProperty(globalThis, 'document', { value: { createElement: (tag: string) => new FakeElement(tag) }, configurable: true });
    try {
      const pressed: string[] = [];
      const [good, bad] = ownButtons(STATE, 'mr', (label) => void pressed.push(label)) as unknown as FakeElement[];
      assert.deepEqual([good?.textContent, good?.title, good?.disabled], ['Объясни MR', 'Объяснить {mr_url}', false]);
      assert.deepEqual([bad?.textContent, bad?.disabled], ['Кривая', true]);
      good?.fire('click');
      assert.deepEqual(pressed, ['Объясни MR']);
      const blocked = ownButtons(STATE, 'mr', () => undefined, 'негде открыться') as unknown as FakeElement[];
      assert.deepEqual(blocked.map((b) => [b.disabled, b.title]), [[true, 'негде открыться'], [true, 'негде открыться']]);
    } finally {
      Reflect.deleteProperty(globalThis, 'document');
    }
  });

  it('trackers.jira.start с `{ key, button }`: первое сообщение из шаблона своей кнопки с ключом задачи, метка задачи прежняя (ST-12012 AC-1)', async () => {
    const created: { prompt?: string; labels?: { task?: { key: string } } }[] = [];
    const commands = new Map<string, (...args: unknown[]) => unknown>();
    const sessions = { create: async (request: (typeof created)[number]) => (created.push(request), { sessionId: 's1' }), find: async () => null, reveal: async () => undefined };
    const asked: string[] = [];
    activateJira(
      {
        ctx: { log: () => undefined },
        sessions: () => sessions,
        projects: () => ({ list: async () => [{ id: 'p1', repos: ['/w/a'] }] }),
        git: () => undefined,
        template: async () => undefined,
        own: async (place: string, label: string) => (asked.push(`${place} ${label}`), 'Объясни {jira_key}'),
        reg: (name: string, handler: (...args: unknown[]) => unknown) => void commands.set(name, handler),
      } as unknown as TrackersEnv,
      { issueOf: () => ({ key: 'DEX-12', summary: 'Сломано', status: 'Open' }) } as unknown as JiraService,
    );
    const reply = await commands.get(JIRA_START)?.('p1', { key: 'DEX-12', button: 'Объясни' });
    assert.deepEqual(reply, { sessionId: 's1', reused: false });
    assert.deepEqual(asked, ['jira Объясни']);
    assert.equal(created[0]?.prompt, 'Объясни DEX-12');
    assert.match(created[0]?.labels?.task?.key ?? '', /jira:DEX-12$/);
  });

  it('ответ команды без набора или отказ - только встроенные кнопки', async () => {
    assert.equal(await readLaunch(async () => undefined), NO_LAUNCH);
    assert.equal(await readLaunch(async () => Promise.reject(new Error('нет'))), NO_LAUNCH);
  });
});
