import { PEOPLE, MEMBERS, STAGES, buildPrompt } from './prompts.js';
import { esc, markdown } from './markdown.js';

const $ = (id) => document.getElementById(id);
const KEY = 'ai-team-room-v1';
const ALL = ['claude', ...MEMBERS];

// ── 저장 ──────────────────────────────────────────────
// 진행 상태(room.run)까지 저장하므로, 피클 앱에 다녀오느라 화면이 새로 열려도 이어진다.
let db = { rooms: [], current: null, modes: {}, roles: {}, review: false, code: '' };
try { db = { ...db, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch { /* 깨진 저장값은 버린다 */ }
for (const r of db.rooms) for (const j of Object.values(r.run?.jobs || {})) if (j.status === 'run') j.status = 'paused';

let auto = [];          // 서버에 키가 연결된 AI
let connection = '서버에 연결하는 중입니다.';
let editing = false;
const live = new Map(); // 작성 중인 글: `${room.id}:${who}` → text
const open = new Set(); // 펼친 말풍선

const save = () => {
  try { localStorage.setItem(KEY, JSON.stringify(db)); }
  catch { toast('저장 공간이 부족합니다. 결과물을 저장하고 지난 강의를 삭제해 주세요.'); }
};
const room = () => db.rooms.find((r) => r.id === db.current);
const modeOf = (who) => {
  const m = db.modes[who];
  if (m === 'off' && who !== 'claude') return 'off';
  return m !== 'manual' && auto.includes(who) ? 'auto' : 'manual';
};
const promptFor = (r, run, who) => buildPrompt({ ...r, roles: db.roles }, run, who);
let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3500);
}

// ── 서버 ──────────────────────────────────────────────
async function checkServer() {
  try {
    const res = await fetch('api/status', { headers: { 'x-app-code': encodeURIComponent(db.code) } });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    auto = data.auto;
    connection = auto.length
      ? `자동 답변 가능: ${auto.map((w) => PEOPLE[w].name).join(', ')}`
      : '연결된 API 키가 없습니다. 모든 AI가 복사·붙여넣기 방식으로 참여합니다.';
  } catch (e) {
    auto = [];
    connection = e instanceof TypeError || e instanceof SyntaxError ? '서버에 연결하지 못했습니다. 복사·붙여넣기 방식만 쓸 수 있습니다.' : e.message;
  }
}

async function callServer(who, body, onDelta) {
  const res = await fetch('api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-app-code': encodeURIComponent(db.code) },
    body: JSON.stringify({ member: who, ...body })
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || '서버 오류입니다.');
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let rest = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const lines = (rest + value).split('\n');
    rest = lines.pop();
    for (const line of lines) {
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.t === 'delta') onDelta(msg.text);
      if (msg.t === 'done') return msg;
      if (msg.t === 'error') throw new Error(msg.error);
    }
  }
  throw new Error('답변이 중간에 끊겼습니다. 다시 시도해 주세요.');
}

// ── 회의 진행 ─────────────────────────────────────────
// 안내(brief) → 방원 의견(members) → 상호 검토(review, 선택) → 최종본(synth)
// chat 은 한 사람에게 따로 묻는 대화.
const jobsFor = (list) => Object.fromEntries(list.map((w) => [w, { status: 'wait' }]));

function startStage(note) {
  const r = room();
  const members = MEMBERS.filter((m) => modeOf(m) !== 'off');
  if (note) r.messages.push({ who: 'user', text: note });
  r.run = { stage: r.stage, note, members, answers: {}, reviews: {}, phase: 'brief', jobs: jobsFor(['claude']) };
  advance(r);
}
function startRevise(note) {
  const r = room();
  r.messages.push({ who: 'user', text: note });
  r.run = { stage: r.stage, note, members: [], answers: {}, reviews: {}, revise: true, phase: 'synth', jobs: jobsFor(['claude']) };
  advance(r);
}
function startChat(who, note) {
  const r = room();
  r.messages.push({ who: 'user', text: `@${PEOPLE[who].name} ${note}` });
  r.run = { stage: r.stage, note, members: [], answers: {}, reviews: {}, phase: 'chat', jobs: jobsFor([who]) };
  advance(r);
}

function advance(r) {
  const run = r.run;
  if (!run) return refresh();
  const jobs = Object.entries(run.jobs);
  if (jobs.every(([, j]) => j.status === 'done' || j.status === 'skip')) {
    const answered = Object.keys(run.answers);
    if (run.phase === 'brief') {
      run.phase = run.members.length ? 'members' : 'synth';
      run.jobs = jobsFor(run.members.length ? run.members : ['claude']);
    } else if (run.phase === 'members' && db.review && answered.length > 1) {
      run.phase = 'review';
      run.jobs = jobsFor(answered);
    } else if (run.phase === 'members' || run.phase === 'review') {
      run.phase = 'synth';
      run.jobs = jobsFor(['claude']);
    } else {
      r.run = null;
      return refresh();
    }
    return advance(r);
  }
  for (const [who, job] of jobs) if (job.status === 'wait' && modeOf(who) === 'auto') runAuto(r, run, who, job);
  refresh();
}

async function runAuto(r, run, who, job) {
  const id = `${r.id}:${who}`;
  job.status = 'run';
  live.set(id, '');
  try {
    const result = await callServer(who, promptFor(r, run, who), (t) => {
      live.set(id, live.get(id) + t);
      const el = document.querySelector(`[data-live="${id}"]`);
      if (el) el.innerHTML = markdown(live.get(id));
    });
    if (r.run !== run || run.jobs[who] !== job) return; // 그만두기를 누른 경우
    finish(r, who, result);
  } catch (e) {
    if (r.run !== run || run.jobs[who] !== job) return;
    job.status = 'error';
    job.error = e instanceof TypeError ? '연결이 끊겼습니다. 다시 시도해 주세요.' : e.message;
    refresh();
  } finally {
    if (r.run !== run || job.status !== 'run') live.delete(id);
  }
}

function finish(r, who, { text, sources = [], truncated = false }) {
  const run = r.run;
  run.jobs[who].status = 'done';
  const label = { brief: '안내', members: '의견', review: '상호 검토', synth: '최종본', chat: '' }[run.phase];
  if (run.phase === 'brief') run.brief = text;
  if (run.phase === 'members') run.answers[who] = withSources(text, sources);
  if (run.phase === 'review') run.reviews[who] = text;
  if (run.phase === 'synth') {
    (r.history[run.stage] ||= []).push(r.docs[run.stage]);
    r.history[run.stage] = r.history[run.stage].filter(Boolean).slice(-3);
    r.docs[run.stage] = withSources(text, sources);
    editing = false;
    r.messages.push({ who, text: `'${STAGES[run.stage].name}' ${run.revise ? '수정본' : '초안'}을 결과물에 올렸습니다. 살펴보시고 고칠 점을 말씀해 주세요.`, label, truncated });
  } else {
    r.messages.push({ who, text, sources, label, truncated });
  }
  advance(r);
}
const withSources = (text, sources) => {
  const missing = sources.filter((s) => !text.includes(s.url));
  return missing.length ? `${text}\n\n검색 출처:\n${missing.map((s) => `- [${s.title.replace(/[[\]]/g, '')}](${s.url})`).join('\n')}` : text;
};

// ── 화면 ──────────────────────────────────────────────
function refresh() { save(); render(); }

const face = (who) => `<div class="face" style="--c:var(--${who})" aria-hidden="true">${PEOPLE[who].short}</div>`;

function messageHtml(m, i, r) {
  if (m.who === 'user') return `<div class="msg user"><div class="bubble">${esc(m.text)}</div></div>`;
  const id = `${r.id}:${i}`;
  const long = m.text.length > 700;
  const src = m.sources?.length
    ? `<details class="src"><summary>출처 ${m.sources.length}개</summary>${m.sources.map((s) => `<div><a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">${esc(s.title)}</a></div>`).join('')}</details>` : '';
  return `<div class="msg ${long && !open.has(id) ? 'long' : ''}">${face(m.who)}<div class="body">
    <div class="who"><b>${PEOPLE[m.who].name}</b> ${m.label || ''}</div>
    ${m.truncated ? '<p class="bad">답변이 중간에 잘렸습니다. 내용을 확인해 주세요.</p>' : ''}
    <div class="bubble md">${markdown(m.text)}</div>
    ${long ? `<button class="more" data-more="${id}">${open.has(id) ? '접기' : '전체 보기'}</button>` : ''}${src}</div></div>`;
}

function jobHtml(r, who, job) {
  if (job.status === 'done' || job.status === 'skip') return '';
  const p = PEOPLE[who];
  const id = `${r.id}:${who}`;
  if (job.status === 'run') {
    return `<div class="msg">${face(who)}<div class="body"><div class="who"><b>${p.name}</b></div>
      <div class="bubble md" data-live="${id}">${live.get(id) ? markdown(live.get(id)) : '<span class="wait">생각하고 있습니다…</span>'}</div></div></div>`;
  }
  const canAuto = modeOf(who) === 'auto';
  const canSkip = who !== 'claude' || r.run.phase === 'chat';
  const manual = !canAuto || job.manual;
  return `<div class="msg">${face(who)}<div class="body" style="flex:1"><div class="who"><b>${p.name}</b></div>
    <div class="bubble task" style="--c:var(--${who})">
    ${job.status === 'error' ? `<p class="bad">${esc(job.error)}</p>` : ''}
    ${manual
      ? `<b>${p.name}에게 물어봐 주세요</b><br>질문을 복사해 ${p.name} 앱에 붙여넣고, 받은 답을 아래에 올려 주세요.
         <div class="acts"><button type="button" class="main" data-job="copy" data-who="${who}">질문 복사</button></div>
         <textarea id="draft-${who}" data-draft="${who}" rows="4" aria-label="${p.name}의 답변" placeholder="${p.name}의 답변 붙여넣기">${esc(job.draft || '')}</textarea>`
      : `${job.status === 'paused' ? '화면이 새로 열려 답변이 멈췄습니다.' : ''}`}
    <div class="acts">
      ${manual ? `<button type="button" data-job="submit" data-who="${who}">답변 올리기</button>` : ''}
      ${canAuto ? `<button type="button" data-job="retry" data-who="${who}">${manual ? '자동으로 받기' : '다시 시도'}</button>` : ''}
      ${!manual ? `<button type="button" data-job="manual" data-who="${who}">직접 붙여넣기</button>` : ''}
      ${canSkip ? `<button type="button" data-job="skip" data-who="${who}">건너뛰기</button>` : ''}
    </div></div></div></div>`;
}

function render() {
  const r = room();
  $('rooms').innerHTML = db.rooms.map((x) => `<option value="${x.id}" ${x.id === db.current ? 'selected' : ''}>${esc(x.info.topic)}</option>`).join('');
  $('rooms').hidden = !r;
  $('edit').hidden = !r;
  for (const id of ['say', 'doc']) $(id).hidden = !r;
  document.querySelector('.stages').hidden = !r;
  document.querySelector('.views').hidden = !r;
  if (!r) {
    $('log').innerHTML = `<div class="empty"><h2>방장 클로드와 방원들이 기다리고 있어요</h2><p>주제와 대상을 알려 주시면 기획, 차시 구성, 활동 설계, 교안을 차례로 함께 만듭니다.</p><button class="main" id="first">첫 강의 만들기</button></div>`;
    $('first').onclick = () => openInfo(true);
    return;
  }
  const busy = Boolean(r.run);
  const draft = r.docs[r.stage];

  $('tabs').innerHTML = STAGES.map((s, i) => `<button data-stage="${i}" ${i === r.stage ? 'aria-current="step"' : ''} ${busy ? 'disabled' : ''}>${r.done[i] ? '✓ ' : `${i + 1}. `}${s.name}</button>`).join('');
  $('acts').innerHTML = busy
    ? '<button data-act="stop">그만두기</button>'
    : !draft
      ? `<button class="main" data-act="start">${STAGES[r.stage].name} 회의 시작</button>`
      : `<button data-act="again">방원에게 다시 묻기</button><button data-act="revise">수정 요청</button>${
        r.stage < STAGES.length - 1 ? '<button class="main" data-act="next">확정하고 다음 단계</button>' : `<button class="main" data-act="next">${r.done[r.stage] ? '확정됨' : '교안 확정'}</button>`}`;

  // 답변을 붙여넣는 중에 화면이 바뀌어도 커서를 잃지 않게 한다.
  const f = document.activeElement;
  const keep = f?.id?.startsWith('draft-') ? [f.id, f.selectionStart, f.selectionEnd] : null;
  const log = $('log');
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 120;
  const oldTop = log.scrollTop;
  log.innerHTML = r.messages.map((m, i) => messageHtml(m, i, r)).join('')
    + Object.entries(r.run?.jobs || {}).map(([w, j]) => jobHtml(r, w, j)).join('')
    || `<div class="empty"><h2>${esc(r.info.topic)}</h2><p>'${STAGES[r.stage].name} 회의 시작'을 누르면 클로드가 역할을 나누고 회의를 엽니다.</p></div>`;
  log.scrollTop = atEnd ? log.scrollHeight : oldTop;
  if (keep && $(keep[0])) { $(keep[0]).focus({ preventScroll: true }); $(keep[0]).setSelectionRange(keep[1], keep[2]); }

  const to = $('to').value || 'claude';
  $('to').innerHTML = ALL.filter((w) => modeOf(w) !== 'off').map((w) => `<option value="${w}" ${w === to ? 'selected' : ''}>${PEOPLE[w].name}에게</option>`).join('');
  document.querySelector('#say button').disabled = busy;

  $('doctitle').textContent = `${r.stage + 1}. ${STAGES[r.stage].name}`;
  $('docbody').innerHTML = draft ? markdown(draft) : '<p class="wait">회의가 끝나면 클로드가 정리한 결과물이 여기에 올라옵니다.</p>';
  $('docbody').hidden = editing;
  $('docedit').hidden = !editing;
  if (editing && document.activeElement !== $('docedit')) $('docedit').value = draft;
  $('docmode').textContent = editing ? '고치기 마침' : '직접 고치기';
  $('docmode').disabled = busy;
  $('copy').disabled = $('print').disabled = !draft;
  $('save').disabled = !r.docs.some(Boolean);
  for (const b of document.querySelectorAll('.views button')) b.setAttribute('aria-pressed', b.dataset.view === document.body.dataset.view);
}

// ── 조작 ──────────────────────────────────────────────
async function copyText(text, done) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const t = document.createElement('textarea');
    t.value = text;
    document.body.append(t);
    t.select();
    const ok = document.execCommand('copy');
    t.remove();
    if (!ok) return toast('복사하지 못했습니다. 브라우저의 복사 권한을 확인해 주세요.');
  }
  toast(done);
}
const takeNote = () => $('text').value.trim();
const clearNote = () => { $('text').value = ''; };

$('acts').onclick = (e) => {
  const act = e.target.dataset.act;
  const r = room();
  if (!act || !r) return;
  if (act === 'stop') { if (confirm('진행 중인 회의를 그만둘까요? 이미 올라온 대화는 남습니다.')) { r.run = null; refresh(); } return; }
  editing = false;
  if (act === 'start' || act === 'again') { startStage(takeNote()); clearNote(); }
  if (act === 'revise') {
    const note = takeNote();
    if (!note) { setView('chat'); $('text').focus(); return toast('고칠 점을 적은 뒤 수정 요청을 눌러 주세요.'); }
    startRevise(note);
    clearNote();
  }
  if (act === 'next') {
    r.done[r.stage] = true;
    if (r.stage < STAGES.length - 1) r.stage++;
    else toast('교안을 확정했습니다. 전체 저장으로 내려받으세요.');
    refresh();
  }
};
$('tabs').onclick = (e) => {
  const s = e.target.dataset.stage;
  if (s === undefined) return;
  editing = false;
  room().stage = Number(s);
  refresh();
};
$('say').onsubmit = (e) => {
  e.preventDefault();
  const note = takeNote();
  if (!note || room().run) return;
  clearNote();
  startChat($('to').value, note);
};
$('text').onkeydown = (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer:fine)').matches) {
    e.preventDefault();
    $('say').requestSubmit();
  }
};
$('log').oninput = (e) => {
  const who = e.target.dataset.draft;
  if (who) { room().run.jobs[who].draft = e.target.value; save(); }
};
$('log').onclick = (e) => {
  const more = e.target.dataset.more;
  if (more) { open.has(more) ? open.delete(more) : open.add(more); return render(); }
  const { job: act, who } = e.target.dataset;
  if (!act) return;
  const r = room();
  const job = r.run.jobs[who];
  if (act === 'copy') {
    const p = promptFor(r, r.run, who);
    return copyText(`${p.system}\n\n${p.prompt}`, `복사했습니다. ${PEOPLE[who].name}에게 붙여넣어 주세요.`);
  }
  if (act === 'submit') {
    const text = (job.draft || '').trim();
    if (!text) return toast('받은 답변을 먼저 붙여넣어 주세요.');
    return finish(r, who, { text });
  }
  if (act === 'manual') { job.manual = true; return refresh(); }
  if (act === 'retry') { job.manual = false; job.status = 'wait'; }
  if (act === 'skip') job.status = 'skip';
  advance(r);
};

function setView(v) { document.body.dataset.view = v; render(); }
document.querySelector('.views').onclick = (e) => { if (e.target.dataset.view) setView(e.target.dataset.view); };
$('docmode').onclick = () => { editing = !editing; render(); if (editing) $('docedit').focus(); };
$('docedit').oninput = () => { const r = room(); r.docs[r.stage] = $('docedit').value; save(); };
$('copy').onclick = () => copyText(room().docs[room().stage], '결과물을 복사했습니다.');
$('print').onclick = () => { editing = false; render(); window.print(); };
$('save').onclick = () => {
  const r = room();
  // 워드와 한글에서 열리는 HTML 문서로 저장한다.
  const body = r.docs.map((d, i) => (d ? `<h1>${i + 1}. ${STAGES[i].name}${r.done[i] ? '' : ' (초안)'}</h1>${markdown(d)}` : '')).filter(Boolean).join('<hr>');
  const html = `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><title>${esc(r.info.topic)}</title><style>body{font-family:"맑은 고딕",sans-serif;line-height:1.6}table{border-collapse:collapse;width:100%}th,td{border:1px solid #888;padding:5px;vertical-align:top}</style></head><body>${body}</body></html>`;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\ufeff', html], { type: 'application/msword' }));
  a.download = `${r.info.topic.replace(/[\\/:*?"<>|]/g, ' ').slice(0, 60)}.doc`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

// ── 강의 정보·설정 창 ─────────────────────────────────
let creating = false;
function openInfo(isNew) {
  creating = isNew;
  const form = $('infoform');
  form.reset();
  if (!isNew) for (const [k, v] of Object.entries(room().info)) form.elements[k].value = v;
  $('remove').hidden = isNew;
  $('infobox').showModal();
}
$('new').onclick = () => openInfo(true);
$('edit').onclick = () => openInfo(false);
$('rooms').onchange = (e) => { db.current = e.target.value; editing = false; refresh(); };
$('infoform').onsubmit = () => {
  const info = Object.fromEntries(new FormData($('infoform')));
  if (creating) {
    const r = { id: crypto.randomUUID?.() || String(Date.now()), info, stage: 0, docs: STAGES.map(() => ''), history: [], done: [], messages: [], run: null };
    db.rooms.unshift(r);
    db.current = r.id;
    editing = false;
  } else room().info = info;
  refresh();
};
$('remove').onclick = () => {
  if (!confirm('이 강의의 대화와 결과물을 모두 삭제할까요? 되돌릴 수 없습니다.')) return;
  room().run = null;
  db.rooms = db.rooms.filter((r) => r.id !== db.current);
  db.current = db.rooms[0]?.id || null;
  $('infobox').close();
  refresh();
};
for (const b of document.querySelectorAll('[data-close]')) b.onclick = () => b.closest('dialog').close();

$('config').onclick = () => {
  const form = $('configform');
  $('connection').textContent = connection;
  $('people').innerHTML = ALL.map((w) => {
    const m = db.modes[w] || 'auto';
    const opt = (v, t) => `<option value="${v}" ${m === v ? 'selected' : ''}>${t}</option>`;
    const canAuto = w !== 'pickle';
    return `<div class="person"><b>${PEOPLE[w].name}</b>
      <select name="mode-${w}" aria-label="${PEOPLE[w].name} 참여 방식">${canAuto ? opt('auto', auto.includes(w) ? '자동 답변' : '자동 (키 필요)') : ''}${opt('manual', '복사·붙여넣기')}${w === 'claude' ? '' : opt('off', '참여 안 함')}</select>
      <input name="role-${w}" aria-label="${PEOPLE[w].name} 역할" value="${esc(db.roles[w] || PEOPLE[w].role)}"></div>`;
  }).join('');
  form.elements.review.checked = db.review;
  form.elements.code.value = db.code;
  $('configbox').showModal();
};
$('configform').onsubmit = async () => {
  const el = $('configform').elements;
  for (const w of ALL) {
    db.modes[w] = el[`mode-${w}`].value;
    db.roles[w] = el[`role-${w}`].value.trim();
  }
  db.review = el.review.checked;
  db.code = el.code.value.trim();
  await checkServer();
  toast(connection);
  refresh();
};

await checkServer();
render();
