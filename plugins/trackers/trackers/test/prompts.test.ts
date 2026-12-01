// Встроенные промпты и подстановки (prompts.ts): перенос «начальный промпт» из test/trackers.test.ts и «подстановка» из test/prompts.test.ts ai-cyborg; своих фраз (файл настроек) здесь нет - это M-17.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_PROMPTS, fillPrompt, PROMPT_IDS, PROMPT_PLACEHOLDERS, taskPrompt } from '../prompts.ts';

describe('FR-1012: начальный промпт', () => {
  it('содержит ссылку, просьбу ознакомиться и подсказку сменить статус', () => {
    const gh = taskPrompt({ kind: 'github', host: 'github.com', path: 'o/r', number: 7 });
    assert.match(gh, /https:\/\/github\.com\/o\/r\/issues\/7/);
    assert.match(gh, /Ознакомься/);
    assert.match(gh, /смени её статус/);
    assert.match(taskPrompt({ kind: 'gitlab', host: 'git.corp', path: 'g/s/p', number: 3 }), /https:\/\/git\.corp\/g\/s\/p\/-\/issues\/3/);
    assert.ok(!gh.startsWith('-'));
  });
  it('S6: текст ровно как у ai-cyborg, команда статуса по трекеру, названия задачи в промпте нет', () => {
    assert.equal(
      taskPrompt({ kind: 'github', host: 'github.com', path: 'acme/demo', number: 3 }),
      'Ознакомься с задачей https://github.com/acme/demo/issues/3. Когда приступишь к работе, смени её статус в трекере (gh issue edit), чтобы было видно, что задача в работе.',
    );
    assert.match(taskPrompt({ kind: 'gitlab', host: 'git.corp', path: 'g/p', number: 1 }), /\(glab issue update\)/);
  });
});

describe('подстановка в промпты', () => {
  it('один проход: подставленное значение заново не разбирается, чужие {имена} остаются', () => {
    assert.equal(fillPrompt('{a} {b} {c}', { a: '{b}', b: 'B' }), '{b} B {c}');
  });
  it('у каждого промпта объявлены подстановки, и текст использует только их', () => {
    for (const id of PROMPT_IDS) {
      const used = [...DEFAULT_PROMPTS[id].text.matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1]);
      for (const name of used) assert.ok(PROMPT_PLACEHOLDERS[id].includes(name ?? ''), `${id}: ${name}`);
    }
  });
});
