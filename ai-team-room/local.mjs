// 내 컴퓨터에서 혼자 쓰는 서버: node local.mjs → http://localhost:4300
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = new URL('./', import.meta.url);
const envFile = fileURLToPath(new URL('.env', here));
if (existsSync(envFile)) process.loadEnvFile(envFile);
process.env.APP_LOCAL = '1';

const port = Number(process.env.PORT) || 4300;
const { default: chat } = await import('./api/chat.js');
const { default: status } = await import('./api/status.js');
const api = { '/api/chat': chat, '/api/status': status };
const files = {
  '/': ['index.html', 'text/html'],
  '/index.html': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/prompts.js': ['prompts.js', 'text/javascript'],
  '/markdown.js': ['markdown.js', 'text/javascript']
};

http.createServer(async (req, res) => {
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (data) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(data));
  };
  try {
    // 다른 웹사이트가 내 컴퓨터의 이 서버를 몰래 부르지 못하게 막는다.
    const hosts = [`localhost:${port}`, `127.0.0.1:${port}`];
    const origin = req.headers.origin;
    if (!hosts.includes(req.headers.host) || (origin && !hosts.some((h) => origin === `http://${h}`))) {
      return res.status(403).json({ error: '허용되지 않은 접속입니다.' });
    }
    const path = new URL(req.url, 'http://localhost').pathname;
    if (api[path]) {
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > 4_000_000) return res.status(413).json({ error: '내용이 너무 깁니다.' });
        chunks.push(c);
      }
      try { req.body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}; }
      catch { return res.status(400).json({ error: '요청 형식이 올바르지 않습니다.' }); }
      return await api[path](req, res);
    }
    if (!files[path]) return res.status(404).json({ error: '없는 주소입니다.' });
    res.setHeader('Content-Type', `${files[path][1]}; charset=utf-8`);
    res.end(await readFile(new URL(files[path][0], here)));
  } catch (error) {
    console.error(error?.message);
    if (!res.headersSent) res.status(500).json({ error: '서버 오류입니다.' });
    else res.end();
  }
}).listen(port, '127.0.0.1', () => console.log(`AI 단톡방: http://localhost:${port}`));
