'use strict';
/* 縁の下 — 第1段階の試作
 * ・データは端末に保存（オフラインでも見られる）し、Googleに接続するとスプレッドシートへ同期
 * ・Gmailから「要返信」を抜き出し、Googleカレンダーの今日の予定を表示
 * ・仕分けルールをGmailのフィルタとして登録
 * ・利用者ごとにGoogleアカウント内のスプレッドシートを使うため、データは完全に分かれる
 */

const $ = (s, r = document) => r.querySelector(s);
const SHEET_NAME = '縁の下データ';
const SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/gmail.modify', // 要返信の抽出、ラベル付けとアーカイブ
  'https://www.googleapis.com/auth/gmail.settings.basic', // 仕分けルール（フィルタ）
  'https://www.googleapis.com/auth/calendar.readonly',
].join(' ');
const ACCENTS = {
  blue: '#8cc4ea', pink: '#f2a9c4', gray: '#bcc3cb', yellow: '#f3d778', green: '#9fd6ac',
};

/* ---------- 保存 ---------- */
const GKEY = 'enoshita:v1:global';
const PKEY = (p) => 'enoshita:v1:profile:' + p;
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) || d; } catch { return d; } };
const store = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { console.warn(e); } };

// G: 端末ごとの設定、P: 利用者（Googleアカウント）ごとのデータ
let G = Object.assign({ theme: 'light', accent: 'blue', scope: 'both', clientId: '', lastProfile: 'local', wasConnected: false }, load(GKEY, {}));
const blankP = () => ({ sort: [], todos: [], mails: [], events: [], dismissed: [], fetched: { mail: 0, cal: 0 }, sheetId: '', workWords: '', workCals: '', dirty: false });
let profile = G.lastProfile || 'local';
let P = Object.assign(blankP(), load(PKEY(profile), {}));
const saveG = () => store(GKEY, G);
const saveP = () => store(PKEY(profile), P);

/* ---------- ユーティリティ ---------- */
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const todayStr = () => ymd(new Date());
const addDays = (s, n) => { const d = new Date(s + 'T00:00:00'); d.setDate(d.getDate() + n); return ymd(d); };
const weekEnd = (s) => { const d = new Date(s + 'T00:00:00'); const w = d.getDay(); return addDays(s, w === 0 ? 0 : 7 - w); }; // 日曜まで
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const WD = '日月火水木金土';
const fmtDue = (s) => { const d = new Date(s + 'T00:00:00'); return `${d.getMonth() + 1}/${d.getDate()}（${WD[d.getDay()]}）`; };
const el = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null) e.append(c.nodeType ? c : document.createTextNode(c));
  return e;
};
const words = (s) => (s || '').split(/[,、\n]/).map((x) => x.trim().toLowerCase()).filter(Boolean);
const matchWords = (text, list) => { const t = (text || '').toLowerCase(); return list.some((w) => t.includes(w)); };
function toast(msg, ms = 2600, undo) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  if (undo) t.append(' ', el('button', { type: 'button', class: 'toastBtn', onclick: () => { t.hidden = true; undo(); } }, '元に戻す'));
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), undo ? Math.max(ms, 6000) : ms);
}

/* ---------- ToDo ---------- */
function addTodo({ title, due = '', scope = 'private', mailId = '' }) {
  P.todos.push({ id: uid(), title: title.trim(), due, scope, done: false, mailId, updated: Date.now(), deleted: false });
  changed();
}
function patchTodo(id, patch) {
  const t = P.todos.find((x) => x.id === id); if (!t) return;
  Object.assign(t, patch, { updated: Date.now() }); changed();
}
const liveTodos = () => P.todos.filter((t) => !t.deleted);
const inScope = (sc) => G.scope === 'both' || sc === G.scope;
function changed() { P.dirty = true; saveP(); render(); scheduleSync(); }

/* ---------- 描画 ---------- */
// 元のメール：リンクが書いてあればそれを、なければメールIDからGmailのURLを作る
const srcUrl = (t) => (/^https:\/\/mail\.google\.com\//.test(t.url || '') ? t.url : t.mailId ? 'https://mail.google.com/mail/u/0/#all/' + encodeURIComponent(t.mailId) : '');

function doneTodo(id) { patchTodo(id, { done: true }); toast('完了にしました', 2600, () => patchTodo(id, { done: false })); }
function dropTodo(id) { patchTodo(id, { deleted: true }); toast('不要にしました', 2600, () => patchTodo(id, { deleted: false })); }

let dueTarget = null;
function editDue(id) {
  const t = P.todos.find((x) => x.id === id); if (!t) return;
  dueTarget = id; $('#dueTitle').textContent = t.title; $('#dueInput').value = t.due || ''; $('#dueDlg').showModal();
}

// スマホ：右へ払うと完了、左へ払うと不要（指・ペンのみ。縦のスクロールはそのまま使える）
function bindSwipe(wrap, row, id) {
  let sx = 0, sy = 0, dx = 0, on = false, lock = '';
  const limit = () => Math.min(120, Math.max(70, wrap.offsetWidth * 0.3));
  const reset = () => { row.style.transform = ''; wrap.classList.remove('r', 'l', 'hit'); };
  row.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' || e.target.closest('button, a')) return;
    on = true; lock = ''; sx = e.clientX; sy = e.clientY; dx = 0; row.style.transition = 'none';
  });
  row.addEventListener('pointermove', (e) => {
    if (!on) return;
    dx = e.clientX - sx; const dy = e.clientY - sy;
    if (!lock) {
      if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.5) { lock = 'h'; try { row.setPointerCapture(e.pointerId); } catch {} }
      else if (Math.abs(dy) > 10) { on = false; reset(); return; }
      else return;
    }
    row.style.transform = `translateX(${dx}px)`;
    wrap.classList.toggle('r', dx > 0); wrap.classList.toggle('l', dx < 0); wrap.classList.toggle('hit', Math.abs(dx) >= limit());
  });
  const end = () => {
    if (!on) return; on = false; row.style.transition = 'transform .2s';
    if (lock === 'h' && Math.abs(dx) >= limit()) { const right = dx > 0; row.style.transform = `translateX(${right ? '' : '-'}110%)`; setTimeout(() => (right ? doneTodo(id) : dropTodo(id)), 160); }
    else reset();
  };
  row.addEventListener('pointerup', end); row.addEventListener('pointercancel', end);
}

function todoItem(t) {
  const meta = [];
  if (t.due) meta.push(el('span', { class: t.due < todayStr() && !t.done ? 'due-over' : '' }, '期限 ' + fmtDue(t.due)));
  const url = srcUrl(t);
  const row = el('div', { class: 'item' + (t.done ? ' done' : '') },
    el('div', { class: 'body' },
      el('div', { class: 'title' }, el('span', { class: 'tag' + (t.scope === 'work' ? ' work' : '') }, t.scope === 'work' ? '仕事' : '私'), t.title),
      meta.length ? el('div', { class: 'meta' }, meta) : null,
      el('div', { class: 'acts2' },
        el('button', { type: 'button', class: 'act no', onclick: () => dropTodo(t.id) }, '不要'),
        el('button', { type: 'button', class: 'act', onclick: () => editDue(t.id) }, '期限修正'),
        el('button', { type: 'button', class: 'act ok', onclick: () => doneTodo(t.id) }, '完了'),
        url ? el('a', { class: 'act', href: url, target: '_blank', rel: 'noopener' }, '元のメール') : null)));
  const wrap = el('div', { class: 'swrap' }, el('div', { class: 'swbg' }, el('span', { class: 'sl' }, '✓ 完了'), el('span', { class: 'sr' }, '不要 ✕')), row);
  bindSwipe(wrap, row, t.id);
  return wrap;
}

function renderDeadlines() {
  const box = $('#deadlines'); box.replaceChildren();
  const td = todayStr(), we = weekEnd(td);
  const list = liveTodos().filter((t) => t.due && !t.done && inScope(t.scope)).sort((a, b) => a.due.localeCompare(b.due));
  const groups = [
    ['期限切れ', 'overdue', (t) => t.due < td],
    ['今日', '', (t) => t.due === td],
    ['今週（日曜まで）', '', (t) => t.due > td && t.due <= we],
    ['それ以降', '', (t) => t.due > we],
  ];
  let any = false;
  for (const [name, cls, fn] of groups) {
    const items = list.filter(fn); if (!items.length) continue; any = true;
    box.append(el('div', { class: 'group ' + cls }, el('h3', {}, `${name}（${items.length}）`), items.map(todoItem)));
  }
  if (!any) box.append(el('div', { class: 'empty' }, '期限のあるToDoはありません。'));
}

function renderTodos() {
  const box = $('#todos'); box.replaceChildren();
  const items = liveTodos().filter((t) => !t.due && inScope(t.scope)).sort((a, b) => Number(a.done) - Number(b.done) || b.updated - a.updated);
  if (!items.length) box.append(el('div', { class: 'empty' }, '期限のないToDoはありません。'));
  else box.append(...items.map(todoItem));
  // 期限つきの完了済みは期限別リストから消えるので、ここに件数だけ出す
  const doneDue = liveTodos().filter((t) => t.due && t.done && inScope(t.scope)).length;
  if (doneDue) box.append(el('div', { class: 'meta', style: 'margin-top:8px' }, `期限つきの完了済み ${doneDue} 件（設定の「完了済みを整理」で消せます）`));
}

function renderEvents() {
  const box = $('#events'); box.replaceChildren();
  $('#todayLabel').textContent = fmtDue(todayStr());
  const list = todayEvents().sort((a, b) => (a.start || '').localeCompare(b.start || ''));
  if (!list.length) {
    box.append(el('div', { class: 'empty' }, connected() ? '今日の予定はありません。' : (P.fetched.cal ? '今日の予定はありません（最終取得時点）。' : 'Googleに接続すると、今日の予定が表示されます。')));
    return;
  }
  for (const e of list) {
    box.append(el('div', { class: 'ev' }, el('div', { class: 't' }, e.allDay ? '終日' : `${e.start.slice(11, 16)}–${e.end.slice(11, 16)}`),
      el('div', {}, el('span', { class: 'tag' + (e.scope === 'work' ? ' work' : '') }, e.scope === 'work' ? '仕事' : '私'), e.title)));
  }
}

function renderMails() {
  const box = $('#mails'); box.replaceChildren();
  const list = openMails();
  $('#mailMeta').textContent = P.fetched.mail ? '取得 ' + new Date(P.fetched.mail).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  if (!list.length) {
    box.append(el('div', { class: 'empty' }, P.fetched.mail ? '対応が必要なメールはありません。' : 'Googleに接続すると、返事が必要なメールだけを抜き出して表示します。'));
    return;
  }
  for (const m of list) {
    box.append(el('div', { class: 'mail' },
      el('div', { class: 'subj' }, el('span', { class: 'tag' + (m.scope === 'work' ? ' work' : '') }, m.scope === 'work' ? '仕事' : '私'), m.subject || '（件名なし）'),
      el('div', { class: 'from' }, `${m.from}　${m.date ? new Date(m.date).toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric' }) : ''}`),
      m.reason ? el('div', { class: 'why' }, '理由：' + m.reason) : null,
      el('div', { class: 'acts' },
        el('button', { onclick: () => { addTodo({ title: '返信：' + (m.subject || m.from), scope: m.scope, mailId: m.id }); toast('ToDoに追加しました'); } }, 'ToDoにする'),
        el('a', { href: 'https://mail.google.com/mail/u/0/#inbox/' + (m.threadId || m.id), target: '_blank', rel: 'noopener' }, el('button', { type: 'button' }, 'Gmailで開く')),
        el('button', { onclick: () => { P.dismissed.push(m.id); saveP(); render(); } }, '対応済み'))));
  }
}

// 保存してある前の日の予定は出さない（終日の予定の終了日は、その日を含まない）
function todayEvents() {
  const td = todayStr();
  const isToday = (e) => { const s = (e.start || '').slice(0, 10), x = (e.end || '').slice(0, 10); return s <= td && (e.allDay ? td < x : td <= x); };
  return P.events.filter((e) => inScope(e.scope) && isToday(e));
}
function openMails() {
  const used = new Set(liveTodos().map((t) => t.mailId).filter(Boolean));
  return P.mails.filter((m) => inScope(m.scope) && !P.dismissed.includes(m.id) && !used.has(m.id));
}

// どのタブも、名前の右にそのタブの件数を出す（完了済みは数えない）
function renderCounts() {
  const todo = liveTodos().filter((t) => !t.done && inScope(t.scope)).length, cal = todayEvents().length;
  const n = { all: cal + todo + openMails().length, todo, mail: sortList('new').length, cal };
  const names = { all: '概要', todo: 'ToDo', mail: '仕分け', cal: '予定' };
  const open = liveTodos().filter((t) => !t.done && inScope(t.scope));
  const sub = { cardEvents: ['今日の予定', cal], cardDeadlines: ['期限別', open.filter((t) => t.due).length], cardMails: ['要返信', openMails().length], cardTodos: ['期限なし', open.filter((t) => !t.due).length] };
  for (const b of subButtons()) b.textContent = sub[b.dataset.card].join(' ');
  for (const b of document.querySelectorAll('#tabs button')) b.textContent = `${names[b.dataset.tab]} ${n[b.dataset.tab]}`;
}

// 概要の中の移動。固定しているヘッダの高さだけ下げて、見出しが隠れないようにする
const subButtons = () => [...document.querySelectorAll('#subtabs button')];
const markSub = (id) => { for (const b of subButtons()) b.classList.toggle('on', b.dataset.card === id); };
let jumping = 0;
function jumpTo(id) {
  const top = $('#' + id).getBoundingClientRect().top + window.scrollY - $('.top').offsetHeight - 8;
  markSub(id); jumping = Date.now() + 900;
  window.scrollTo({ top, behavior: 'smooth' });
}
// スクロールに合わせて、今見ている項目に色を付ける
function spySub() {
  if ($('#subtabs').hidden || Date.now() < jumping) return;
  const line = $('.top').offsetHeight + 40;
  const passed = subButtons().map((b) => b.dataset.card).map((id) => [id, $('#' + id).getBoundingClientRect().top]).filter(([, y]) => y <= line);
  markSub(passed.length ? passed.sort((a, b) => b[1] - a[1])[0][0] : 'cardEvents');
}

function render() {
  document.documentElement.dataset.theme = G.theme;
  document.documentElement.dataset.accent = G.accent;
  $('meta[name=theme-color]').content = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#eaf4fb';
  for (const b of document.querySelectorAll('#scopeSeg button')) b.classList.toggle('on', b.dataset.scope === G.scope);
  if (G.scope !== 'both') $('#addScope').value = G.scope;
  const tab = ['todo', 'mail', 'cal'].includes(G.tab) ? G.tab : 'all';
  $('main').dataset.tab = tab;
  for (const b of document.querySelectorAll('#tabs button')) { b.classList.toggle('on', b.dataset.tab === tab); b.setAttribute('aria-current', b.dataset.tab === tab ? 'page' : 'false'); }
  renderSort();
  renderEvents(); renderDeadlines(); renderMails(); renderTodos();
  renderCounts();
  $('#subtabs').hidden = tab !== 'all';
  spySub();
  setSyncLabel();
}

/* ---------- Google 認証 ---------- */
let token = null, tokenExp = 0, gisLoading = null;
const connected = () => !!token && Date.now() < tokenExp;
const online = () => navigator.onLine;

function loadGis() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  if (gisLoading) return gisLoading;
  gisLoading = new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client'; s.async = true;
    s.onload = res; s.onerror = () => { gisLoading = null; rej(new Error('Googleの認証ライブラリを読み込めませんでした')); };
    document.head.append(s);
  });
  return gisLoading;
}

async function connect(interactive) {
  if (!G.clientId) { if (interactive) { openSettings(); toast('先にOAuthクライアントIDを入力してください'); } return false; }
  if (!online()) { if (interactive) toast('オフラインです'); return false; }
  await loadGis();
  return new Promise((resolve) => {
    const tc = google.accounts.oauth2.initTokenClient({
      client_id: G.clientId, scope: SCOPES,
      callback: (r) => {
        if (r.error) { setSync('err', '接続できません'); resolve(false); return; }
        token = r.access_token; tokenExp = Date.now() + (r.expires_in - 60) * 1000; resolve(true);
      },
      error_callback: () => resolve(false),
    });
    tc.requestAccessToken({ prompt: interactive ? '' : 'none' });
  });
}

async function gfetch(url, opts = {}, retry = true) {
  if (!connected() && !(await connect(false))) throw new Error('未接続');
  const r = await fetch(url, Object.assign({}, opts, { headers: Object.assign({ Authorization: 'Bearer ' + token }, opts.headers || {}) }));
  if (r.status === 401 && retry) { token = null; return gfetch(url, opts, false); }
  if (!r.ok) throw Object.assign(new Error(`Google API ${r.status}`), { status: r.status });
  const text = await r.text();
  return text ? JSON.parse(text) : null;
}

async function afterConnect() {
  const prof = await gfetch('https://gmail.googleapis.com/gmail/v1/users/me/profile');
  switchProfile(prof.emailAddress);
  G.wasConnected = true; saveG();
  $('#account').textContent = '接続中：' + profile;
  await Promise.allSettled([syncSheet().then(syncSort), fetchCalendar(), fetchMails()]);
  render();
}

function switchProfile(email) {
  if (email === profile) return;
  const old = P, had = localStorage.getItem(PKEY(email));
  profile = email; G.lastProfile = email;
  P = Object.assign(blankP(), load(PKEY(email), {}));
  // 未接続で作ったToDoは、初めて接続したアカウントに引き継ぐ
  if (!had && (old.todos.length || old.sort?.length)) { P.todos = old.todos; P.sort = old.sort || []; P.workWords = old.workWords; P.workCals = old.workCals; P.dirty = true; }
  saveG(); saveP();
}

/* ---------- スプレッドシート同期 ---------- */
const HEAD = ['id', 'タイトル', '期限', '区分', '完了', 'メールID', '更新', '削除', 'リンク'];
let syncing = false, syncTimer = null;

function setSync(cls, text) { const s = $('#syncState'); s.className = 'sync ' + cls; s.textContent = text; }
function setSyncLabel() {
  if (!online()) return setSync('', 'オフライン');
  if (!connected()) return setSync('', G.clientId ? '未接続' : '端末内のみ');
  setSync('ok', P.dirty ? '同期待ち' : '同期済み');
}
function scheduleSync() { clearTimeout(syncTimer); if (connected() && online()) syncTimer = setTimeout(() => syncSheet().then(syncSort).catch(() => setSync('err', '同期に失敗')), 1500); }

async function ensureSheet() {
  if (P.sheetId) return P.sheetId;
  const q = encodeURIComponent(`name='${SHEET_NAME}' and trashed=false and mimeType='application/vnd.google-apps.spreadsheet'`);
  const found = await gfetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&pageSize=1`);
  if (found.files?.length) P.sheetId = found.files[0].id;
  else {
    const made = await gfetch('https://sheets.googleapis.com/v4/spreadsheets', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ properties: { title: SHEET_NAME }, sheets: [{ properties: { title: 'todos' } }] }),
    });
    P.sheetId = made.spreadsheetId;
    await gfetch(`https://sheets.googleapis.com/v4/spreadsheets/${P.sheetId}/values/todos!A1:I1?valueInputOption=RAW`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values: [HEAD] }),
    });
  }
  saveP(); return P.sheetId;
}

const toRow = (t) => [t.id, t.title, t.due || '', t.scope, t.done ? 1 : 0, t.mailId || '', t.updated, t.deleted ? 1 : 0, t.url || ''];
const fromRow = (r) => ({ id: r[0], title: r[1] || '', due: r[2] || '', scope: r[3] === 'work' ? 'work' : 'private', done: String(r[4]) === '1', mailId: r[5] || '', updated: Number(r[6]) || 0, deleted: String(r[7]) === '1', url: r[8] || '' });

async function syncSheet() {
  if (syncing || !connected()) return; syncing = true; setSync('', '同期中…');
  try {
    const id = await ensureSheet();
    if (!syncSheet.head) { await gfetch(`https://sheets.googleapis.com/v4/spreadsheets/${id}/values/todos!A1:I1?valueInputOption=RAW`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values: [HEAD] }) }); syncSheet.head = true; }
    const res = await gfetch(`https://sheets.googleapis.com/v4/spreadsheets/${id}/values/todos!A2:I`);
    const remote = (res.values || []).filter((r) => r[0]).map(fromRow);
    const map = new Map(P.todos.map((t) => [t.id, t]));
    for (const r of remote) { const l = map.get(r.id); if (!l || r.updated > l.updated) map.set(r.id, Object.assign(r, { url: r.url || (l && l.url) || '' })); else if (!l.url && r.url) l.url = r.url; }
    P.todos = [...map.values()];
    const rows = P.todos.map(toRow);
    const base = `https://sheets.googleapis.com/v4/spreadsheets/${id}/values`;
    await gfetch(`${base}/todos!A2:I:clear`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    if (rows.length) await gfetch(`${base}/todos!A2:I${rows.length + 1}?valueInputOption=RAW`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values: rows }) });
    P.dirty = false; saveP(); render();
  } catch (e) { console.warn(e); setSync('err', '同期に失敗'); }
  finally { syncing = false; }
}

/* ---------- カレンダー ---------- */
async function fetchCalendar() {
  const start = new Date(); start.setHours(0, 0, 0, 0);
  const end = new Date(start); end.setDate(end.getDate() + 1);
  const cals = await gfetch('https://www.googleapis.com/calendar/v3/users/me/calendarList?minAccessRole=reader');
  const workCals = words(P.workCals);
  const out = [];
  for (const c of (cals.items || []).filter((c) => c.selected !== false).slice(0, 10)) {
    const q = new URLSearchParams({ timeMin: start.toISOString(), timeMax: end.toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '30' });
    const ev = await gfetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(c.id)}/events?${q}`).catch(() => ({ items: [] }));
    for (const e of ev.items || []) {
      if (e.status === 'cancelled') continue;
      const allDay = !!e.start?.date;
      out.push({ id: c.id + e.id, title: e.summary || '（無題）', allDay, start: e.start?.dateTime || e.start?.date + 'T00:00', end: e.end?.dateTime || e.end?.date + 'T00:00', scope: matchWords(c.summary + ' ' + (c.summaryOverride || ''), workCals) ? 'work' : 'private' });
    }
  }
  // 終日以外は開始時刻をローカル時刻の文字列にそろえる
  P.events = out.map((e) => e.allDay ? e : Object.assign(e, { start: ymd(new Date(e.start)) + 'T' + new Date(e.start).toTimeString().slice(0, 5), end: ymd(new Date(e.end)) + 'T' + new Date(e.end).toTimeString().slice(0, 5) }));
  P.fetched.cal = Date.now(); saveP();
}

/* ---------- Gmail：要返信の判定（明らかにボールがこちらにあるものだけ） ---------- */
const STRONG = [
  /(ですか|ますか|でしょうか|でしょうかね)[？?。\s]/,
  /(ください|くださいますか|いただけますか|いただけませんか|いただけますでしょうか|頂けますか)[？?。\s]/,
  /(お答え|ご回答|回答|ご返信|返信|ご返答|返答|お返事|ご連絡|お知らせ|教えて)(を|の程|のほど)?(ください|下さい|お願い|いただ|頂)/,
  /\b(let me know|please (reply|respond|confirm|advise|get back)|could you|can you|would you|do you (have|want|know)|any update)\b/i,
];
const MEDIUM = [/[？?]/, /(ご確認|ご検討|ご対応|ご提出|ご都合|ご希望)(ください|いただ|頂|お願い)/, /お願い(いたします|します|致します)/];

function judge(subject, body) {
  const text = (subject + '\n' + body).replace(/https?:\/\/\S+/g, ' ');
  let score = 0, reason = '';
  for (const re of STRONG) { const m = text.match(re); if (m) { score += 2; reason = reason || '「' + around(text, m.index, m[0].length) + '」'; break; } }
  for (const re of MEDIUM) { if (re.test(text)) score += 1; }
  return { hit: score >= 2, reason };
}
function around(t, i, len) { const s = Math.max(0, i - 14), e = Math.min(t.length, i + len + 14); return t.slice(s, e).replace(/\s+/g, ' ').trim(); }

function plainBody(payload) {
  const parts = []; (function walk(p) { if (!p) return; if (p.mimeType === 'text/plain' && p.body?.data) parts.push(p.body.data); (p.parts || []).forEach(walk); })(payload);
  if (!parts.length && payload?.body?.data) parts.push(payload.body.data);
  const dec = (b) => { try { return new TextDecoder('utf-8').decode(Uint8Array.from(atob(b.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))); } catch { return ''; } };
  const raw = parts.map(dec).join('\n');
  const lines = raw.split(/\r?\n/), keep = [];
  for (const l of lines) { if (keep.length && /^(>|On .+wrote:|-{3,}\s*Original|差出人:|From:|.*\d{4}年.*(書きました|のメッセージ))/.test(l.trim())) break; if (!l.startsWith('>')) keep.push(l); }
  return keep.join('\n').slice(0, 4000);
}

async function fetchMails() {
  const q = 'in:inbox newer_than:14d -category:promotions -category:social -category:forums -category:updates -from:me';
  const list = await gfetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=40&q=${encodeURIComponent(q)}`);
  const ids = (list.messages || []).map((m) => m.id);
  const workWords = words(P.workWords);
  const hdr = (m, n) => (m.payload?.headers || []).find((h) => h.name.toLowerCase() === n)?.value || '';
  const out = [];
  for (let i = 0; i < ids.length; i += 5) {
    const got = await Promise.all(ids.slice(i, i + 5).map((id) => gfetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=full`).catch(() => null)));
    for (const m of got) {
      if (!m) continue;
      const subject = hdr(m, 'subject'), from = hdr(m, 'from').replace(/<.*>/, '').trim() || hdr(m, 'from');
      const r = judge(subject, plainBody(m.payload));
      if (!r.hit) continue;
      out.push({ id: m.id, threadId: m.threadId, subject, from, date: Number(m.internalDate) || 0, reason: r.reason, scope: matchWords([hdr(m, 'from'), hdr(m, 'to'), subject].join(' '), workWords) ? 'work' : 'private' });
    }
  }
  P.mails = out.sort((a, b) => b.date - a.date);
  P.fetched.mail = Date.now(); saveP();
}

/* ---------- 仕分けルール（Gmailのフィルタ） ---------- */
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const postJson = (url, body) => gfetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const splitList = (s) => (s || '').split(/[,、\n]/).map((x) => x.trim()).filter(Boolean);

// 入力を検索条件にする。条件が意図より広がる入力は受け付けない
function buildRule(fromText, subjectText) {
  const froms = splitList(fromText), subjects = splitList(subjectText);
  if (!froms.length) throw new Error('差出人を入力してください');
  if (froms.some((f) => !/^[^\s"'(){}|-][^\s"'(){}|]*[@.][^\s"'(){}|]+$/.test(f))) throw new Error('差出人はメールアドレスかドメインで入力してください');
  if (subjects.some((w) => /["(){}]/.test(w))) throw new Error('件名の語に " ( ) { } は使えません');
  const criteria = { from: froms.join(' OR ') };
  if (subjects.length) criteria.query = `subject:(${subjects.map((w) => `"${w}"`).join(' OR ')})`;
  return criteria;
}
const ruleSearch = (c) => `in:inbox from:(${c.from})` + (c.query ? ' ' + c.query : '');

const ruleMsg = (text) => { const m = $('#ruleMsg'); if (m) m.textContent = text; };
function ruleError(e) {
  console.warn(e);
  ruleMsg(e.status === 403 ? '権限がありません。「Googleに接続」を押して、すべての項目を許可してください。'
    : e.message === '未接続' ? '先に「Googleに接続」を押してください。' : '失敗しました：' + e.message);
}

async function ensureLabel(name) {
  const res = await gfetch(`${GMAIL}/labels`);
  const hit = (res.labels || []).find((l) => l.name.toLowerCase() === name.toLowerCase());
  if (hit) return hit.id;
  return (await postJson(`${GMAIL}/labels`, { name })).id;
}

async function matchingIds(q) {
  const ids = []; let page = '';
  do {
    const res = await gfetch(`${GMAIL}/messages?maxResults=500&q=${encodeURIComponent(q)}${page ? '&pageToken=' + page : ''}`);
    ids.push(...(res.messages || []).map((m) => m.id));
    page = res.nextPageToken || '';
  } while (page);
  return ids;
}

async function addRule() {
  const btn = $('#ruleAddBtn'); btn.disabled = true;
  try {
    const criteria = buildRule($('#ruleFrom').value, $('#ruleSubject').value);
    const name = $('#ruleLabel').value.trim();
    if (!name) throw new Error('ラベル名を入力してください');
    if (!connected()) throw new Error('未接続');
    ruleMsg('作成中…');
    const labelId = await ensureLabel(name);
    let done = 'ルールを作成しました。';
    try { await postJson(`${GMAIL}/settings/filters`, { criteria, action: { addLabelIds: [labelId], removeLabelIds: ['INBOX'] } }); }
    catch (e) { if (e.status !== 400) throw e; done = 'ルールは作成できませんでした（同じルールがあるか、条件に誤りがあります）。'; if (!$('#rulePast').checked) { ruleMsg(done); return; } }
    if ($('#rulePast').checked) {
      const ids = await matchingIds(ruleSearch(criteria));
      if (ids.length && confirm(`受信トレイの ${ids.length} 件に「${name}」を付けてアーカイブします。よろしいですか？`)) {
        for (let i = 0; i < ids.length; i += 1000) await postJson(`${GMAIL}/messages/batchModify`, { ids: ids.slice(i, i + 1000), addLabelIds: [labelId], removeLabelIds: ['INBOX'] });
        done += `過去分 ${ids.length} 件を整理しました。`;
      } else done += ids.length ? '過去分はそのままです。' : '当てはまる過去分はありません。';
    }
    await renderRules();
    ruleMsg(done);
  } catch (e) { ruleError(e); }
  finally { btn.disabled = false; }
}

// ラベルを付けて受信トレイから外すフィルタだけを一覧にする
async function renderRules() {
  const box = $('#ruleList'); if (!box) return;
  box.replaceChildren();
  if (!connected()) return;
  try {
    const [f, l] = await Promise.all([gfetch(`${GMAIL}/settings/filters`), gfetch(`${GMAIL}/labels`)]);
    const names = new Map((l.labels || []).map((x) => [x.id, x.name]));
    const rules = (f?.filter || []).filter((r) => r.action?.removeLabelIds?.includes('INBOX') && r.action.addLabelIds?.some((id) => id.startsWith('Label_')));
    box.replaceChildren(...rules.map((r) => {
      const c = r.criteria || {};
      const cond = [c.from && '差出人 ' + c.from, c.to && '宛先 ' + c.to, c.subject && '件名 ' + c.subject, c.query].filter(Boolean).join(' / ');
      const label = r.action.addLabelIds.map((id) => names.get(id) || id).join('、');
      return el('div', { class: 'item' },
        el('div', { class: 'body' }, el('div', { class: 'title' }, '→ ' + label), el('div', { class: 'meta' }, cond || 'その他の条件')),
        el('button', { type: 'button', class: 'x', title: 'ルールを削除', 'aria-label': 'ルールを削除', onclick: () => removeRule(r.id, `${cond} → ${label}`) }, '×'));
    }));
  } catch (e) { ruleError(e); }
}

async function removeRule(id, text) {
  if (!confirm(`このルールをGmailから削除します。\n${text}`)) return;
  try {
    await gfetch(`${GMAIL}/settings/filters/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await renderRules();
    ruleMsg('ルールを削除しました（整理済みのメールはそのままです）。');
  } catch (e) { ruleError(e); }
}

/* ---------- 更新・設定 ---------- */
async function refreshAll() {
  const b = $('#refreshBtn'); b.classList.add('spin');
  try {
    if (!online()) { toast('オフラインのため、保存済みの内容を表示しています'); return; }
    if (!connected()) { if (!(await connect(!G.wasConnected ? true : false))) { if (G.clientId && !connected()) toast('未接続です。設定から接続してください'); return; } }
    await afterConnect();
    toast('更新しました');
  } catch (e) { console.warn(e); toast('更新に失敗しました：' + e.message); }
  finally { b.classList.remove('spin'); render(); }
}

function openSettings() {
  $('#setTheme').value = G.theme; $('#setClientId').value = G.clientId;
  $('#setWorkWords').value = P.workWords; $('#setWorkCals').value = P.workCals;
  $('#account').textContent = connected() ? '接続中：' + profile : '';
  $('#accentRow').hidden = G.theme === 'dark';
  for (const b of document.querySelectorAll('.sw')) b.classList.toggle('on', b.dataset.accent === G.accent);
  ruleMsg(''); renderRules();
  $('#settings').showModal();
}

function sampleData() {
  const td = todayStr();
  const s = [
    ['見積書を送る', addDays(td, -1), 'work'], ['会議資料の確認', td, 'work'], ['電気料金の支払い', td, 'private'],
    ['歯医者の予約', addDays(td, 3), 'private'], ['提出書類の下書き', addDays(td, 8), 'work'], ['本を読む', '', 'private'], ['年末の買い出しリスト作成', '', 'private'],
  ];
  for (const [title, due, scope] of s) P.todos.push({ id: uid(), title, due, scope, done: false, mailId: '', updated: Date.now(), deleted: false });
  P.dirty = true; saveP(); render(); scheduleSync();
}

function init() {
  // テーマカラーの丸ボタン
  const pick = $('#accentPick');
  for (const [k, c] of Object.entries(ACCENTS)) pick.append(el('button', { type: 'button', class: 'sw', 'data-accent': k, style: `background:${c}`, 'aria-label': k, onclick: () => { G.accent = k; saveG(); render(); openSettingsRefresh(); } }));
  const openSettingsRefresh = () => { for (const b of document.querySelectorAll('.sw')) b.classList.toggle('on', b.dataset.accent === G.accent); };

  for (const b of document.querySelectorAll('#tabs button')) b.addEventListener('click', () => { G.tab = b.dataset.tab; saveG(); render(); window.scrollTo(0, 0); });
  $('#sortFile').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) importSort(f).catch((x) => toast('取り込みに失敗：' + x.message)); e.target.value = ''; });
  for (const b of subButtons()) b.addEventListener('click', () => jumpTo(b.dataset.card));
  window.addEventListener('scroll', spySub, { passive: true });
  for (const b of document.querySelectorAll('#scopeSeg button')) b.addEventListener('click', () => { G.scope = b.dataset.scope; saveG(); render(); });
  $('#addForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const title = $('#addTitle').value.trim(); if (!title) return;
    addTodo({ title, due: $('#addDue').value, scope: $('#addScope').value });
    $('#addTitle').value = ''; $('#addDue').value = '';
  });
  $('#refreshBtn').addEventListener('click', refreshAll);
  $('#settingsBtn').addEventListener('click', openSettings);
  $('#setTheme').addEventListener('change', (e) => { G.theme = e.target.value; saveG(); $('#accentRow').hidden = G.theme === 'dark'; render(); });
  $('#setClientId').addEventListener('change', (e) => { G.clientId = e.target.value.trim(); saveG(); render(); });
  $('#setWorkWords').addEventListener('change', (e) => { P.workWords = e.target.value; saveP(); });
  $('#setWorkCals').addEventListener('change', (e) => { P.workCals = e.target.value; saveP(); });
  $('#connectBtn').addEventListener('click', async () => {
    G.clientId = $('#setClientId').value.trim(); saveG();
    try { if (await connect(true)) { await afterConnect(); toast('接続しました'); $('#account').textContent = '接続中：' + profile; ruleMsg(''); renderRules(); } else toast('接続できませんでした'); }
    catch (e) { toast('接続に失敗：' + e.message); }
  });
  $('#disconnectBtn').addEventListener('click', () => {
    if (token && window.google?.accounts?.oauth2) google.accounts.oauth2.revoke(token, () => {});
    token = null; tokenExp = 0; G.wasConnected = false; saveG(); $('#account').textContent = ''; render(); toast('接続を解除しました（端末内のデータは残っています）');
  });
  $('#ruleAddBtn')?.addEventListener('click', addRule);
  $('#dueDlg form')?.addEventListener('submit', (e) => {
    const v = e.submitter ? e.submitter.value : 'save';
    if (!dueTarget || (v !== 'save' && v !== 'clear')) return;
    const id = dueTarget, t = P.todos.find((x) => x.id === id); dueTarget = null; if (!t) return;
    const prev = t.due || '', next = v === 'clear' ? '' : $('#dueInput').value;
    if (next === prev) return;
    patchTodo(id, { due: next });
    toast(next ? '期限を ' + fmtDue(next) + ' にしました' : '期限をなしにしました', 2600, () => patchTodo(id, { due: prev }));
  });
  $('#sampleBtn').addEventListener('click', () => { sampleData(); toast('サンプルを入れました'); });
  $('#clearDoneBtn').addEventListener('click', () => { P.todos.filter((t) => t.done && !t.deleted).forEach((t) => { t.deleted = true; t.updated = Date.now(); }); changed(); toast('完了済みを整理しました'); });

  const net = () => { $('#offline').hidden = online(); setSyncLabel(); };
  window.addEventListener('online', () => { net(); if (P.dirty) scheduleSync(); });
  window.addEventListener('offline', net);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && connected() && Date.now() - P.fetched.mail > 10 * 60 * 1000) refreshAll(); });

  net(); render();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  // 以前に接続していれば、静かに再接続を試みる（失敗しても何も出さない）
  if (G.wasConnected && G.clientId && online()) connect(false).then((ok) => ok && afterConnect()).catch(() => {});
}
init();
