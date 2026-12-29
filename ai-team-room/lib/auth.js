import { createHash, timingSafeEqual } from 'node:crypto';

const digest = (value) => createHash('sha256').update(String(value)).digest();

// 통과하면 null, 막히면 { status, error }.
// APP_LOCAL 은 local.mjs(내 컴퓨터 전용, 127.0.0.1)만 켠다.
export function denied(req) {
  const expected = String(process.env.APP_ACCESS_CODE || '').trim();
  if (!expected) {
    if (process.env.APP_LOCAL === '1') return null;
    return { status: 503, error: '서버에 접근 코드(APP_ACCESS_CODE)가 설정되지 않아 잠겨 있습니다.' };
  }
  let given = '';
  try { given = decodeURIComponent(req.headers['x-app-code'] || ''); } catch { /* 틀린 코드로 처리 */ }
  if (timingSafeEqual(digest(given), digest(expected))) return null;
  return { status: 401, error: '접근 코드가 맞지 않습니다. 설정에서 다시 입력해 주세요.' };
}
