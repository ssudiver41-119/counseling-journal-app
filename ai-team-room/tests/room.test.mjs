import test from 'node:test';
import assert from 'node:assert/strict';
import { ask, askClaude } from '../lib/providers.js';
import { denied } from '../lib/auth.js';
import { markdown } from '../markdown.js';
import { buildPrompt } from '../prompts.js';

const realFetch = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.APP_ACCESS_CODE;
  delete process.env.APP_LOCAL;
});
const reply = (body, status = 200) => { globalThis.fetch = async () => new Response(JSON.stringify(body), { status }); };

test('접근 코드가 없으면 배포 서버는 잠기고, 틀리면 거절한다', () => {
  assert.equal(denied({ headers: {} }).status, 503);
  process.env.APP_ACCESS_CODE = '긴비밀';
  assert.equal(denied({ headers: { 'x-app-code': 'x' } }).status, 401);
  assert.equal(denied({ headers: { 'x-app-code': '%' } }).status, 401);
  assert.equal(denied({ headers: { 'x-app-code': encodeURIComponent('긴비밀') } }), null);
});

test('챗GPT 답변과 출처를 읽는다', async () => {
  reply({ status: 'completed', output: [{ type: 'web_search_call' }, { type: 'message', content: [{ type: 'output_text', text: '의견', annotations: [{ type: 'url_citation', url: 'https://a.kr', title: 'A' }] }] }] });
  assert.deepEqual(await ask.chatgpt({ system: 's', prompt: 'p' }), { text: '의견', sources: [{ url: 'https://a.kr', title: 'A' }], truncated: false });
});

test('제미나이의 생각 부분은 빼고 잘림을 알린다', async () => {
  reply({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '생각', thought: true }, { text: '답' }] }, groundingMetadata: { groundingChunks: [{ web: { uri: 'https://b.kr', title: 'B' } }] } }] });
  const r = await ask.gemini({ system: 's', prompt: 'p' });
  assert.equal(r.text, '답');
  assert.equal(r.truncated, true);
  assert.equal(r.sources.length, 1);
});

test('클로드의 검색이 이어지면 계속 받고, 거절은 오류로 알린다', async () => {
  const turns = [
    { stop_reason: 'pause_turn', content: [{ type: 'text', text: '가' }] },
    { stop_reason: 'end_turn', content: [{ type: 'text', text: '나' }] }
  ];
  const calls = [];
  const clientOf = (list) => ({ beta: { messages: { stream: (p) => {
    calls.push(p.messages.length);
    const m = list.shift();
    return {
      async *[Symbol.asyncIterator]() { for (const c of m.content) yield { type: 'content_block_delta', delta: { type: 'text_delta', text: c.text } }; },
      finalMessage: async () => m
    };
  } } } });
  assert.equal((await askClaude({ system: 's', prompt: 'p', search: true, client: clientOf(turns) })).text, '가나');
  assert.deepEqual(calls.length, 2);
  await assert.rejects(askClaude({ system: 's', prompt: 'p', client: clientOf([{ stop_reason: 'refusal', content: [] }]) }), /답하지 않았습니다/);
});

test('AI 답변 속 HTML과 위험한 링크는 실행되지 않는다', () => {
  const html = markdown('<img src=x onerror=alert(1)> [x](javascript:alert(1)) [y](https://a.kr/"onclick=1)');
  assert.ok(!html.includes('<img') && !html.includes('href="javascript') && !html.includes('"onclick'));
  assert.match(markdown('|구간|분|\n|---|---|\n|도입|10|'), /<td>도입<\/td>/);
});

test('교안 단계에는 앞 단계 결과가 모두 전달된다', () => {
  const room = { info: { topic: '인권' }, docs: ['기획본', '구성본', '활동본', ''], messages: [] };
  const run = { stage: 3, phase: 'synth', members: [], answers: { pickle: '피클 의견' }, reviews: {}, note: '' };
  const { prompt, search } = buildPrompt(room, run, 'claude');
  for (const s of ['기획본', '구성본', '활동본', '피클 의견', '[추가 확인 필요]']) assert.ok(prompt.includes(s), s);
  assert.equal(search, true);
});
