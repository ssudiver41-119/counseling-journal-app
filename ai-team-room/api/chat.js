import { denied } from '../lib/auth.js';
import { ask, hasKey, toUserError } from '../lib/providers.js';

const MAX_CHARS = 300000;
const TIMEOUT_MS = 285000;

// 한 번에 AI 한 명을 부른다. 응답은 한 줄에 JSON 하나씩:
//   {t:'ping'} {t:'delta',text} {t:'done',text,sources,truncated} {t:'error',error}
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST만 가능합니다.' });
  const no = denied(req);
  if (no) return res.status(no.status).json({ error: no.error });

  const { member, system, prompt, search } = req.body || {};
  if (!Object.hasOwn(ask, member) || typeof system !== 'string' || typeof prompt !== 'string' || !prompt.trim()) {
    return res.status(400).json({ error: '요청 형식이 올바르지 않습니다.' });
  }
  if (system.length + prompt.length > MAX_CHARS) {
    return res.status(413).json({ error: '내용이 너무 깁니다. 결과물을 줄여 주세요.' });
  }
  if (!hasKey(member)) return res.status(409).json({ error: '이 AI의 API 키가 연결되어 있지 않습니다.' });

  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('X-Accel-Buffering', 'no');
  res.statusCode = 200;
  const send = (line) => { if (!res.writableEnded && !res.destroyed) res.write(JSON.stringify(line) + '\n'); };
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
  const ping = setInterval(() => send({ t: 'ping' }), 10000);
  res.on('close', () => abort.abort()); // 화면을 닫으면 호출도 멈춰 비용을 아낀다
  send({ t: 'ping' });
  try {
    const result = await ask[member]({
      system, prompt, search: search === true, signal: abort.signal,
      onDelta: (text) => send({ t: 'delta', text })
    });
    send({ t: 'done', ...result });
  } catch (error) {
    send({ t: 'error', error: toUserError(member, error).message });
  } finally {
    clearTimeout(timer);
    clearInterval(ping);
    res.end();
  }
}
