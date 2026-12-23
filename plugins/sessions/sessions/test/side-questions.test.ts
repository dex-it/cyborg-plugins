// Утверждения test/side-questions.test.ts ai-cyborg. Отличия: вызывающая сессия названа id строкой; маршруты проверяются обработчиком `ctx.os.serve.http`
// (по настоящему сокету - ui-side-question.test.ts); оборванное соединение распознаётся следующим опросом, а не событием сокета.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mcpHandler, type McpBackend } from '../mcp.ts';
import { isSideId, parseSideAnswer, SIDE_ALIVE_MS, SideQuestions } from '../side-questions.ts';
import { DEFAULT_SIDE_QUESTION, MAX_HISTORY_TURNS, sideFailure, sidePrompt, sideStartAction, sideUsageLine } from '../side-question.ts';

describe('очередь вопросов к моду сессии', () => {
  it('без опроса мода вопрос сразу получает no-mod', async () => {
    const side = new SideQuestions();
    assert.deepEqual(await side.ask('1', 'q'), { ok: false, reason: 'no-mod' });
  });

  it('ждущий мод получает вопрос сразу, его ответ возвращается спросившему', async () => {
    const side = new SideQuestions();
    const polled = side.next('1');
    const answered = side.ask('1', 'что это?');
    const ask = await polled;
    assert.equal(ask?.prompt, 'что это?');
    assert.equal(side.answer('2', ask!.id, { ok: true, text: 'чужой' }), false, 'ответ другой сессии не принимается');
    assert.equal(side.answer('1', ask!.id, { ok: true, text: 'ответ' }), true);
    assert.deepEqual(await answered, { ok: true, text: 'ответ' });
    assert.equal(side.answer('1', ask!.id, { ok: true, text: 'повтор' }), false);
  });

  it('вопрос между опросами ждёт в очереди; мод считается живым SIDE_ALIVE_MS', async () => {
    let now = 0;
    const side = new SideQuestions(() => now, 5);
    assert.equal(await side.next('1'), null, 'опрос без вопроса заканчивается пустым');
    now = SIDE_ALIVE_MS - 1;
    const answered = side.ask('1', 'q');
    const ask = await side.next('1');
    side.answer('1', ask!.id, { ok: false, reason: 'empty-reply' });
    assert.deepEqual(await answered, { ok: false, reason: 'empty-reply' });
    now = 2 * SIDE_ALIVE_MS;
    assert.equal(side.ready('1'), false);
  });

  it('вопрос, отданный в оборванное соединение, уходит следующему опросу', async () => {
    const side = new SideQuestions();
    const first = side.next('1');
    const answered = side.ask('1', 'q');
    const lost = await first;
    const again = await side.next('1');
    assert.equal(again?.id, lost?.id);
    side.answer('1', again!.id, { ok: true, text: 'a' });
    assert.equal((await answered).text, 'a');
  });

  it('вопрос, потерянный дважды, закрывается причиной, а не отдаётся без конца', async () => {
    const side = new SideQuestions(Date.now, 5);
    const first = side.next('1');
    const answered = side.ask('1', 'q');
    await first;
    assert.ok(await side.next('1'));
    assert.equal(await side.next('1'), null);
    assert.deepEqual(await answered, { ok: false, reason: 'lost' });
  });

  it('без ответа мода - timeout; завершение сессии закрывает её вопросы', async () => {
    const slow = new SideQuestions(Date.now, 1000, 10);
    void slow.next('1');
    assert.deepEqual(await slow.ask('1', 'q'), { ok: false, reason: 'timeout' });
    const side = new SideQuestions();
    void side.next('1');
    const answered = side.ask('1', 'q');
    side.drop('1');
    assert.deepEqual(await answered, { ok: false, reason: 'session-ended' });
    assert.equal(side.ready('1'), false);
  });

  it('мод занят форком дольше SIDE_ALIVE_MS: новый вопрос ждёт в очереди, а не получает no-mod', async () => {
    let now = 0;
    const side = new SideQuestions(() => now, 5);
    const polled = side.next('1');
    const first = side.ask('1', 'поясни фрагмент');
    const taken = await polled;
    assert.ok(taken);
    now = SIDE_ALIVE_MS + 1_000;
    const second = side.ask('1', 'уточнение');
    side.answer('1', taken.id, { ok: true, text: 'ответ на первый' });
    await first;
    const next = await side.next('1');
    assert.equal(next?.prompt, 'уточнение');
    side.answer('1', next.id, { ok: true, text: 'ответ на второй' });
    assert.deepEqual(await second, { ok: true, text: 'ответ на второй' });
  });

  it('снятый вопрос уходит из очереди, а форку, который его задаёт, alive говорит прекратить', async () => {
    const side = new SideQuestions(Date.now, 5);
    await side.next('1');
    const queued = side.ask('1', 'в очереди', 'a1');
    assert.equal(side.cancel('1', 'a1'), true);
    assert.deepEqual(await queued, { ok: false, reason: 'cancelled' });
    assert.equal(await side.next('1'), null, 'снятый вопрос мод уже не получает');
    const polled = side.next('1');
    const running = side.ask('1', 'у форка', 'a2');
    assert.equal((await polled)?.id, 'a2');
    assert.equal(side.alive('1', 'a2'), true);
    assert.equal(side.alive('2', 'a2'), false, 'чужой сессии вопрос не принадлежит');
    assert.equal(side.cancel('2', 'a2'), false, 'чужая сессия вопрос не снимает');
    side.cancel('1', 'a2');
    assert.deepEqual(await running, { ok: false, reason: 'cancelled' });
    assert.equal(side.alive('1', 'a2'), false);
    assert.equal(side.answer('1', 'a2', { ok: true, text: 'поздно' }), false, 'ответ прерванного форка не принимается');
    assert.equal(await side.next('1'), null, 'снятый вопрос не отдаётся повторно');
  });

  it('номер вопроса от вида: повтор занятого - bad-request; номер проверяется', async () => {
    const side = new SideQuestions(Date.now, 5);
    void side.next('1');
    void side.ask('1', 'q', 'same');
    assert.deepEqual(await side.ask('1', 'q', 'same'), { ok: false, reason: 'bad-request' });
    side.drop('1');
    assert.equal(isSideId('0b5e-4f_1'), true);
    for (const bad of ['', 'a b', 'x'.repeat(65), 5, null]) assert.equal(isSideId(bad), false, String(bad));
  });

  it('ответ мода разбирается по известным полям', () => {
    assert.equal(parseSideAnswer({ text: 'x' }), null);
    assert.deepEqual(parseSideAnswer({ id: 'a', isAnswered: true, text: 't', ms: 12, usage: { cache_read_input_tokens: 5, input_tokens: 'x' }, extra: 1 }), {
      id: 'a',
      answer: { ok: true, text: 't', ms: 12, usage: { input_tokens: undefined, output_tokens: undefined, cache_read_input_tokens: 5, cache_creation_input_tokens: undefined } },
    });
    assert.deepEqual(parseSideAnswer({ id: 'b', isAnswered: false, reason: 'api-error', status: 529 }), { id: 'b', answer: { ok: false, reason: 'api-error', status: 529 } });
  });
});

describe('маршруты /side сервера Cyborg', () => {
  const backend: McpBackend = { tools: () => [], call: async () => '' };
  const request = (path: string, body: unknown, token = 'свой', method = 'POST') => ({ method, path, headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });

  it('мод забирает вопрос по своему токену и присылает ответ; чужой токен - 401', async () => {
    const side = new SideQuestions();
    const handle = mcpHandler({ callerOf: () => undefined, backend, version: 'v', side: { questions: side, sessionOf: (t) => (t === 'свой' ? '7' : undefined) } });
    assert.equal((await handle(request('/side/next', {}, 'wrong'))).status, 401);
    assert.equal((await handle(request('/side/next', {}, 'свой', 'GET'))).status, 405);
    const polled = handle(request('/side/next', {}));
    const answered = side.ask('7', 'вопрос');
    const asked = await polled;
    assert.equal(asked.status, 200);
    const ask = JSON.parse(asked.body ?? '') as { id: string; prompt: string };
    assert.equal(ask.prompt, 'вопрос');
    assert.equal((await handle(request('/side/answer', { id: 'нет такого', isAnswered: true, text: 'x' }))).status, 404);
    assert.equal((await handle(request('/side/answer', {}))).status, 400);
    assert.equal((await handle(request('/side/answer', { id: ask.id, isAnswered: true, text: 'ответ', ms: 3 }))).status, 204);
    assert.deepEqual(await answered, { ok: true, text: 'ответ', ms: 3 });
  });

  it('/side/alive: 204, пока ответ нужен, 410 - снят; номер и токен проверяются', async () => {
    const side = new SideQuestions();
    const handle = mcpHandler({ callerOf: () => undefined, backend, version: 'v', side: { questions: side, sessionOf: (t) => (t === 'свой' ? '7' : undefined) } });
    void side.next('7');
    void side.ask('7', 'вопрос', 'q1');
    assert.equal((await handle(request('/side/alive', { id: 'q1' }))).status, 204);
    assert.equal((await handle(request('/side/alive', { id: 'q1' }, 'wrong'))).status, 401);
    side.cancel('7', 'q1');
    assert.equal((await handle(request('/side/alive', { id: 'q1' }))).status, 410);
    assert.equal((await handle(request('/side/alive', { id: 'a b' }))).status, 400);
  });

  it('без очереди вопросов маршрутов /side нет', async () => {
    const handle = mcpHandler({ callerOf: () => 1, backend, version: 'v' });
    assert.equal((await handle(request('/side/next', {}))).status, 404);
  });
});

describe('текст вопроса форку', () => {
  it('обёртка, фрагмент, недавняя история и вопрос; пустой вопрос - пояснить фрагмент', () => {
    const history = Array.from({ length: MAX_HISTORY_TURNS + 2 }, (_, i) => ({ question: `в${i}`, answer: `о${i}` }));
    const prompt = sidePrompt('  фрагмент  ', history, '');
    assert.match(prompt, /^<system-reminder>This is a side question/);
    assert.match(prompt, /<fragment>\nфрагмент\n<\/fragment>/);
    assert.ok(!prompt.includes('Вопрос: в0\n'), 'старые вопросы окна отброшены');
    assert.ok(prompt.includes(`Вопрос: в${MAX_HISTORY_TURNS + 1}`));
    assert.ok(prompt.endsWith(`Вопрос: ${DEFAULT_SIDE_QUESTION}`));
  });

  it('отдельный Shift при начатой переписке: тот же фрагмент - к ней, без ответа - спросить снова, другой - новая', () => {
    assert.equal(sideStartAction(undefined, 'a'), 'new');
    assert.equal(sideStartAction({ fragment: 'a', asked: true }, '  a\n'), 'focus');
    assert.equal(sideStartAction({ fragment: 'a', asked: false }, 'a'), 'ask');
    assert.equal(sideStartAction({ fragment: 'a', asked: true }, 'b'), 'new');
    assert.equal(sideFailure({ ok: false, reason: 'cancelled' }), 'Вопрос снят.');
  });

  it('причины без ответа и строка расхода', () => {
    assert.match(sideFailure({ ok: false, reason: 'no-mod' }), /cyborg-ask/);
    assert.match(sideFailure({ ok: false, reason: 'api-error', status: 529 }), /529/);
    assert.equal(sideUsageLine({ ok: true }), '');
    assert.equal(
      sideUsageLine({ ok: true, ms: 5100, usage: { cache_read_input_tokens: 44006, cache_creation_input_tokens: 0, input_tokens: 143, output_tokens: 25 } }),
      `из кэша ${(44006).toLocaleString('ru-RU')} · в кэш 0 · без кэша 143 · ответ 25 · 5,1 с`,
    );
  });
});
