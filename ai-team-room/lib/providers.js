// AI 회사별 호출. 모두 { text, sources, truncated } 를 돌려준다.
// 프롬프트와 답변은 로그에 남기지 않는다.

export const MEMBERS = {
  claude: { key: 'ANTHROPIC_API_KEY', modelVar: 'CLAUDE_MODEL', model: 'claude-opus-5-6' },
  chatgpt: { key: 'OPENAI_API_KEY', modelVar: 'OPENAI_MODEL', model: 'gpt-6.3-astra' },
  gemini: { key: 'GEMINI_API_KEY', modelVar: 'GEMINI_MODEL', model: 'gemini-3.8-flash' }
};

const env = (name) => String(process.env[name] || '').trim();
export const hasKey = (member) => Boolean(MEMBERS[member] && env(MEMBERS[member].key));
const modelOf = (member) => env(MEMBERS[member].modelVar) || MEMBERS[member].model;

export class UserError extends Error {}

function uniqueSources(list) {
  const seen = new Map();
  for (const s of list) {
    if (s && /^https?:\/\//.test(s.url || '') && !seen.has(s.url)) {
      seen.set(s.url, { url: s.url, title: String(s.title || s.url) });
    }
  }
  return [...seen.values()].slice(0, 20);
}

function explain(status) {
  if (status === 400) return '요청 형식이나 모델 설정이 맞지 않습니다. 모델명 설정을 확인해 주세요.';
  if (status === 401 || status === 403) return 'API 키가 올바르지 않거나 권한이 없습니다.';
  if (status === 404) return '설정된 모델을 찾을 수 없습니다. 모델명 설정을 확인해 주세요.';
  if (status === 429) return '사용 한도 또는 잔액이 부족합니다. 해당 회사의 결제 화면을 확인해 주세요.';
  if (status >= 500) return '해당 AI 서비스가 잠시 혼잡합니다. 조금 뒤 다시 시도해 주세요.';
  return '답변을 받지 못했습니다.';
}

export function toUserError(member, error) {
  if (error instanceof UserError) return error;
  if (error?.name === 'AbortError' || error?.name === 'APIUserAbortError') {
    return new UserError('답변이 너무 오래 걸려 중단했습니다. 다시 시도해 주세요.');
  }
  const status = Number(error?.status) || 0;
  // 서버 기록에는 상태 코드와 회사가 보낸 오류 설명만 남긴다.
  console.error('[chat]', member, status || 'network', String(error?.message || '').slice(0, 200));
  return new UserError(status ? explain(status) : 'AI 서비스에 연결하지 못했습니다.');
}

async function postJson(url, headers, body, signal) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw Object.assign(new Error(data?.error?.message || 'upstream error'), { status: res.status });
  }
  return data;
}

function finish(text, sources, truncated) {
  if (!text.trim()) throw new UserError('빈 답변이 왔습니다. 다시 시도해 주세요.');
  return { text: text.trim(), sources: uniqueSources(sources), truncated: Boolean(truncated) };
}

// client 는 테스트에서 가짜로 바꿔 끼울 수 있다.
export async function askClaude({ system, prompt, search, signal, onDelta, client }) {
  if (!client) {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    client = new Anthropic({ apiKey: env('ANTHROPIC_API_KEY') });
  }
  const model = modelOf('claude');
  const params = {
    model,
    max_tokens: 32000,
    system,
    output_config: { effort: 'medium' }
  };
  // 안전 분류기가 거절하면 서버가 다른 클로드 모델로 이어서 답하게 한다.
  if (/^claude-(opus-5|fable-5|sonnet-5-[56])/.test(model)) {
    params.betas = ['server-side-fallback-2026-07-01'];
    params.fallbacks = 'default';
  }
  if (search) params.tools = [{ type: 'web_search_20260318', name: 'web_search', max_uses: 5 }];

  const messages = [{ role: 'user', content: prompt }];
  const sources = [];
  let text = '';
  let message;
  for (let turn = 0; turn < 4; turn++) {
    const stream = client.beta.messages.stream({ ...params, messages }, { signal });
    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        text += event.delta.text;
        onDelta?.(event.delta.text);
      }
    }
    message = await stream.finalMessage();
    for (const block of message.content) {
      if (block.type === 'text') for (const c of block.citations || []) sources.push(c);
    }
    if (message.stop_reason !== 'pause_turn') break;
    messages.push({ role: 'assistant', content: message.content });
  }
  if (message.stop_reason === 'refusal') {
    throw new UserError('클로드가 이 요청에는 답하지 않았습니다. 표현을 바꿔 다시 시도해 주세요.');
  }
  return finish(text, sources, message.stop_reason !== 'end_turn');
}

async function askChatGPT({ system, prompt, signal }) {
  const data = await postJson(
    'https://api.openai.com/v1/responses',
    { Authorization: `Bearer ${env('OPENAI_API_KEY')}` },
    {
      model: modelOf('chatgpt'),
      instructions: system,
      input: prompt,
      tools: [{ type: 'web_search' }],
      max_output_tokens: 16000,
      store: false
    },
    signal
  );
  const parts = (data.output || [])
    .filter((item) => item.type === 'message')
    .flatMap((item) => item.content || []);
  const refusal = parts.find((p) => p.type === 'refusal');
  if (refusal) throw new UserError('챗GPT가 이 요청에는 답하지 않았습니다.');
  const texts = parts.filter((p) => p.type === 'output_text');
  return finish(
    texts.map((p) => p.text).join('\n'),
    texts.flatMap((p) => p.annotations || []).filter((a) => a.type === 'url_citation'),
    data.status === 'incomplete'
  );
}

async function askGemini({ system, prompt, signal }) {
  const data = await postJson(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelOf('gemini'))}:generateContent`,
    { 'x-goog-api-key': env('GEMINI_API_KEY') },
    {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      tools: [{ google_search: {} }],
      generationConfig: { maxOutputTokens: 16000 }
    },
    signal
  );
  const candidate = data.candidates?.[0];
  return finish(
    (candidate?.content?.parts || []).filter((p) => p.text && !p.thought).map((p) => p.text).join(''),
    (candidate?.groundingMetadata?.groundingChunks || []).map((c) => ({ url: c.web?.uri, title: c.web?.title })),
    candidate?.finishReason && candidate.finishReason !== 'STOP'
  );
}

export const ask = { claude: askClaude, chatgpt: askChatGPT, gemini: askGemini };
