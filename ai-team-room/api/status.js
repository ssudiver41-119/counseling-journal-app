import { denied } from '../lib/auth.js';
import { MEMBERS, hasKey } from '../lib/providers.js';

// 어떤 AI에 키가 연결되어 있는지만 알려 준다(키 값은 보내지 않는다).
export default function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const no = denied(req);
  if (no) return res.status(no.status).json({ error: no.error });
  return res.status(200).json({ auto: Object.keys(MEMBERS).filter(hasKey) });
}
