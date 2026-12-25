'use strict';
/* 仕分け：定期タスクがスプレッドシートの「sort」に追記したメール由来のやることを、残す・いらない・対応済みに分ける
 * 列：id, 区分, 種類, やること, 依頼元, 受信日, 期限, 詳細(JSON), 判定, 判定日時, 決めた期限, 対応済みの根拠(JSON)
 * アプリが書き換えるのは 判定・判定日時・決めた期限 だけ（根拠は空欄のときに取り込み分を入れる） */
const SORT_HEAD = ['id', '区分', '種類', 'やること', '依頼元', '受信日', '期限', '詳細', '判定', '判定日時', '決めた期限', '対応済みの根拠'];
let sortView = 'new', sortSyncing = false, sortLast = null;

const parseJson = (s) => { try { return JSON.parse(s) || null; } catch { return null; } };
const sortFromRow = (r) => ({ id: r[0], scope: r[1] === 'work' ? 'work' : 'private', kind: r[2] || '', title: r[3] || '', from: r[4] || '', recv: r[5] || '', due: r[6] || '', detail: parseJson(r[7]), c: r[8] || '', t: Number(r[9]) || 0, myDue: r[10] || '', res: parseJson(r[11]) });
const sortToRow = (x) => [x.id, x.scope, x.kind, x.title, x.from, x.recv, x.due, x.detail ? JSON.stringify(x.detail) : '', x.c, x.t || '', x.myDue, x.res ? JSON.stringify(x.res) : ''];

const sortState = (x) => (x.c === 'keep' || x.c === 'drop' || x.c === 'done' ? x.c : x.c !== 'back' && x.res ? 'done' : 'new');
const sortDue = (x) => x.myDue || x.due || '';
const sortList = (state) => (P.sort || []).filter((x) => inScope(x.scope) && sortState(x) === state)
  .sort((a, b) => (sortDue(a) || '9999').localeCompare(sortDue(b) || '9999') || a.id.localeCompare(b.id));

async function syncSort() {
  if (sortSyncing || !connected()) return; sortSyncing = true;
  try {
    const sid = await ensureSheet();
    const base = `https://sheets.googleapis.com/v4/spreadsheets/${sid}/values`;
    let res;
    try { res = await gfetch(`${base}/sort!A2:L`); }
    catch (e) {
      if (e.status !== 400) throw e; // シートがまだ無い
      await postJson(`https://sheets.googleapis.com/v4/spreadsheets/${sid}:batchUpdate`, { requests: [{ addSheet: { properties: { title: 'sort' } } }] });
      await gfetch(`${base}/sort!A1:L1?valueInputOption=RAW`, { method: 'PUT', body: JSON.stringify({ values: [SORT_HEAD] }), headers: { 'Content-Type': 'application/json' } });
      res = {};
    }
    const rows = res?.values || [];
    const local = new Map((P.sort || []).map((x) => [x.id, x]));
    const out = [], updates = [], seen = new Set();
    rows.forEach((r, i) => {
      if (!r[0] || seen.has(r[0])) return; seen.add(r[0]);
      const remote = sortFromRow(r), mine = local.get(r[0]);
      if (mine && mine.t > remote.t) {
        remote.c = mine.c; remote.t = mine.t; remote.myDue = mine.myDue;
        updates.push({ range: `sort!I${i + 2}:K${i + 2}`, values: [[mine.c, mine.t, mine.myDue]] });
      }
      if (mine?.res && !remote.res) { remote.res = mine.res; updates.push({ range: `sort!L${i + 2}`, values: [[JSON.stringify(mine.res)]] }); }
      out.push(remote);
    });
    const added = [...local.values()].filter((x) => !seen.has(x.id));
    if (updates.length) await postJson(`${base}:batchUpdate`, { valueInputOption: 'RAW', data: updates });
    if (added.length) await postJson(`${base}/sort!A:L:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { values: added.map(sortToRow) });
    // 通信中に操作された分は、端末の新しいほうを残す
    const now = new Map((P.sort || []).map((x) => [x.id, x]));
    P.sort = [...out, ...added].map((x) => { const n = now.get(x.id); return n && n.t > x.t ? n : x; });
    saveP(); render();
  } catch (e) { console.warn(e); setSync('err', '仕分けの同期に失敗'); }
  finally { sortSyncing = false; }
}

/* 判定に合わせてToDoも直す。idは定期タスクと同じ形（work-… / mail-…）にして重複を防ぐ */
const todoIdOf = (x) => (x.scope === 'work' ? 'work-' : 'mail-') + x.id;
function sortTodo(x, state) {
  const id = todoIdOf(x);
  let t = P.todos.find((y) => y.id === id);
  if (!t) {
    if (state === 'new') return;
    t = { id, title: x.title, due: sortDue(x), scope: x.scope, done: false, mailId: '', url: x.detail?.u || '', updated: 0, deleted: false };
    P.todos.push(t);
  }
  // 「いらない」は削除の印を残し、定期タスクが追加し直さないようにする
  Object.assign(t, { deleted: state === 'drop', done: state === 'done', updated: Date.now() });
  if (sortDue(x)) t.due = sortDue(x);
}

function judgeSort(id, c, label) {
  const x = P.sort.find((y) => y.id === id); if (!x) return;
  const prev = { c: x.c };
  const apply = (v) => { x.c = v; x.t = Date.now(); sortTodo(x, sortState(x)); changed(); };
  sortLast = () => apply(prev.c || (x.res ? 'back' : ''));
  apply(c);
  if (label) toast(label, 2600, sortLast);
}

function sortSetDue(id, due) {
  const x = P.sort.find((y) => y.id === id); if (!x) return;
  x.myDue = due; x.t = Date.now();
  const t = P.todos.find((y) => y.id === todoIdOf(x));
  if (t) Object.assign(t, { due: sortDue(x), updated: Date.now() });
  changed();
}

const calUrl = (x) => {
  const d = sortDue(x), q = new URLSearchParams({ action: 'TEMPLATE', text: x.title, details: x.detail?.u || '' });
  if (d) q.set('dates', d.replace(/-/g, '') + '/' + addDays(d, 1).replace(/-/g, ''));
  return 'https://calendar.google.com/calendar/render?' + q;
};
const mailLink = (u, label) => (/^https:\/\/mail\.google\.com\//.test(u || '') ? el('a', { class: 'act', href: u, target: '_blank', rel: 'noopener' }, label) : null);

function sortDetail(x) {
  const d = x.detail || {}, r = x.res;
  return el('details', { class: 'sdetail' }, el('summary', {}, '中身を確認'),
    d.s ? el('div', { class: 'title' }, d.s) : null,
    el('div', { class: 'meta' }, [d.f, d.d].filter(Boolean).join('　')),
    d.p?.length ? el('ul', {}, d.p.map((p) => el('li', {}, p))) : null,
    d.n ? el('div', { class: 'meta' }, d.n) : null,
    r ? el('div', { class: 'meta' }, `送信メールで対応済み（${r.d || ''}）：${r.w || ''}`) : null,
    el('div', { class: 'acts2' }, mailLink(d.u, '元のメール'), mailLink(r?.u, '送ったメール'), (d.x || []).map((u, i) => mailLink(u, '関連' + (i + 1)))));
}

function sortCard(x, swipe) {
  const due = sortDue(x);
  const card = el('div', { class: 'scard' },
    el('div', { class: 'meta' }, el('span', { class: 'tag' + (x.scope === 'work' ? ' work' : '') }, x.scope === 'work' ? '仕事' : '私'), x.kind),
    el('div', { class: 'sdue' + (due && due < todayStr() ? ' due-over' : '') }, due ? fmtDue(due) + (due < todayStr() ? '・期限切れ' : '') : '期限なし'),
    el('div', { class: 'stitle' }, x.title),
    el('div', { class: 'meta' }, `依頼元 ${x.from}　受信日 ${x.recv}`),
    sortDetail(x),
    el('div', { class: 'acts2' },
      el('label', { class: 'act' }, '期限を決める', el('input', { type: 'date', class: 'sdate', value: due, onchange: (e) => sortSetDue(x.id, e.target.value) })),
      el('a', { class: 'act', href: calUrl(x), target: '_blank', rel: 'noopener' }, 'カレンダーに追加')));
  if (swipe) bindSortSwipe(card, x.id);
  return card;
}

// 右へ払うと「残す」、左へ払うと「いらない」
function bindSortSwipe(card, id) {
  let sx = 0, sy = 0, dx = 0, on = false, lock = '';
  const reset = () => { card.style.transform = ''; card.classList.remove('r', 'l'); };
  card.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' || e.target.closest('button, a, label, summary')) return;
    on = true; lock = ''; dx = 0; sx = e.clientX; sy = e.clientY; card.style.transition = 'none';
  });
  card.addEventListener('pointermove', (e) => {
    if (!on) return;
    dx = e.clientX - sx; const dy = e.clientY - sy;
    if (!lock) {
      if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.5) { lock = 'h'; try { card.setPointerCapture(e.pointerId); } catch {} }
      else { if (Math.abs(dy) > 10) { on = false; reset(); } return; }
    }
    card.style.transform = `translateX(${dx}px) rotate(${dx / 40}deg)`;
    card.classList.toggle('r', dx > 80); card.classList.toggle('l', dx < -80);
  });
  const end = () => {
    if (!on) return; on = false; card.style.transition = 'transform .2s';
    if (lock === 'h' && Math.abs(dx) > 80) judgeSort(id, dx > 0 ? 'keep' : 'drop', dx > 0 ? '残すにしました' : 'いらないにしました');
    else reset();
  };
  card.addEventListener('pointerup', end); card.addEventListener('pointercancel', end);
}

function renderSort() {
  const box = $('#sort'); if (!box) return;
  const counts = Object.fromEntries(['new', 'keep', 'drop', 'done'].map((s) => [s, sortList(s).length]));
  const tab = document.querySelector('#tabs [data-tab="mail"]');
  tab.textContent = counts.new ? `仕分け ${counts.new}` : '仕分け';
  const views = [['new', '未仕分け'], ['keep', '残す'], ['drop', 'いらない'], ['done', '対応済み']];
  box.replaceChildren(el('div', { class: 'seg sviews' }, views.map(([k, name]) =>
    el('button', { type: 'button', class: sortView === k ? 'on' : '', onclick: () => { sortView = k; renderSort(); } }, `${name} ${counts[k]}`))));
  const list = sortList(sortView);
  if (!(P.sort || []).length) { box.append(el('div', { class: 'empty' }, 'まだ仕分けのデータがありません。Googleに接続するか、設定の「仕分けデータを取り込む」を使ってください。')); return; }
  if (sortView === 'new') {
    const x = list[0];
    if (!x) box.append(el('div', { class: 'empty' }, '未仕分けはありません。'));
    else box.append(sortCard(x, true), el('div', { class: 'sbtns' },
      el('button', { type: 'button', class: 'act no', onclick: () => judgeSort(x.id, 'drop', 'いらないにしました') }, '← いらない'),
      el('button', { type: 'button', class: 'act', onclick: () => judgeSort(x.id, 'done', '対応済みにしました') }, '対応済み'),
      el('button', { type: 'button', class: 'act ok', onclick: () => judgeSort(x.id, 'keep', '残すにしました') }, '残す →')),
      el('p', { class: 'hint' }, 'スマホは右へ払うと「残す」、左へ払うと「いらない」です。どちらもメールは消えません。'));
    return;
  }
  if (!list.length) box.append(el('div', { class: 'empty' }, 'ありません。'));
  for (const x of list) box.append(el('div', { class: 'sitem' }, sortCard(x, false),
    el('button', { type: 'button', class: 'act', onclick: () => judgeSort(x.id, x.res ? 'back' : '', '未仕分けに戻しました') }, '未仕分けに戻す')));
}

/* 以前の仕分けページから書き出したファイルを取り込む */
async function importSort(file) {
  const data = parseJson(await file.text());
  if (!data || !Array.isArray(data.sort)) return toast('仕分けデータのファイルではありません');
  const have = new Set((P.sort || []).map((x) => x.id));
  const add = data.sort.filter((x) => x && x.id && !have.has(x.id));
  P.sort = [...(P.sort || []), ...add];
  changed(); toast(`${add.length}件を取り込みました`);
  await syncSort();
}
