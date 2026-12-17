// 東証「適時開示情報閲覧サービス」（無料・公式）から TOB 関連の開示を拾い、data/tdnet.json に保存する
// 新しい開示が見つかったら GitHub Issue を作って通知する（GITHUB_TOKEN / GITHUB_REPOSITORY が必要）
const fs = require('fs');
const path = require('path');

const BASE = 'https://www.release.tdnet.info/inbs/';
const UA = 'Mozilla/5.0 (tob-tracker; personal use; polling every 30min)';
const DATA_PATH = path.join(__dirname, '..', 'data', 'tdnet.json');
const KEEP_DAYS = 31;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jstDate = (offsetDays = 0) => {
  const d = new Date(Date.now() + 9 * 3600 * 1000 + offsetDays * 86400000);
  return d.toISOString().slice(0, 10); // YYYY-MM-DD (JST)
};

// ---- 既存データ ----
let store = { updatedAt: null, done: {}, items: [] };
const firstRun = !fs.existsSync(DATA_PATH);
if (!firstRun) {
  try { store = { done: {}, items: [], ...JSON.parse(fs.readFileSync(DATA_PATH, 'utf8')) }; } catch (e) { console.warn('tdnet.json 読込失敗、新規作成します'); }
}
const known = new Set(store.items.map((x) => x.id));

// ---- HTML 読み取り ----
function decode(buf) {
  const head = buf.slice(0, 3000).toString('latin1');
  if (/charset=["']?(shift_jis|sjis|x-sjis|windows-31j|cp932)/i.test(head)) return new TextDecoder('shift_jis').decode(buf);
  return new TextDecoder('utf-8').decode(buf);
}
const strip = (s) => s.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/\s+/g, ' ').trim();
function cell(row, cls) {
  const m = row.match(new RegExp(`<td[^>]*class="[^"]*\\b${cls}\\b[^"]*"[^>]*>([\\s\\S]*?)</td>`, 'i'));
  return m ? m[1] : '';
}
function parseRows(html) {
  const rows = [];
  for (const chunk of html.split(/<tr[\s>]/i).slice(1)) {
    if (!/kjTime/.test(chunk)) continue;
    const titleCell = cell(chunk, 'kjTitle');
    const href = (titleCell.match(/href="([^"]+\.pdf)"/i) || [])[1] || '';
    const code5 = strip(cell(chunk, 'kjCode'));
    rows.push({
      time: strip(cell(chunk, 'kjTime')),
      code: /^[0-9A-Z]{4}0?$/.test(code5) ? code5.slice(0, 4) : '',
      name: strip(cell(chunk, 'kjName')),
      title: strip(titleCell),
      pdf: /^[0-9A-Za-z_]+\.pdf$/.test(href) ? BASE + href : '',
    });
  }
  return rows;
}
async function fetchListPage(dateKey, page) {
  const url = `${BASE}I_list_${String(page).padStart(3, '0')}_${dateKey}.html`;
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return decode(Buffer.from(await res.arrayBuffer()));
}
async function fetchDay(date) {
  const key = date.replace(/-/g, '');
  const all = [];
  for (let p = 1; p <= 30; p++) {
    const html = await fetchListPage(key, p);
    if (html == null) break;
    const rows = parseRows(html);
    if (p === 1 && rows.length === 0 && !/該当|ありません/.test(html)) {
      console.warn(`${date}: 一覧の形式を読み取れませんでした（先頭: ${html.slice(0, 300).replace(/\s+/g, ' ')}）`);
    }
    all.push(...rows);
    if (!rows.length || !html.includes(`I_list_${String(p + 1).padStart(3, '0')}_${key}`)) break;
    await sleep(1500);
  }
  return all;
}

// ---- TOB 関連の判定 ----
function kindOf(t) {
  if (!/公開買付/.test(t)) return null;
  if (/撤回/.test(t)) return '撤回';
  if (/^[（(]訂正[）)]|訂正届出書|訂正に関する/.test(t)) return '訂正';
  if (/結果/.test(t)) return '結果';
  if (/変更|引上げ|引き上げ|延長/.test(t)) return '条件変更';
  if (/意見表明|賛同|応募推奨/.test(t)) return '意見表明';
  if (/予定/.test(t)) return '予定';
  if (/開始|実施/.test(t)) return '開始';
  return 'その他';
}
// ---- 通知（GitHub Issue） ----
async function notify(newItems) {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) { console.log('GITHUB_TOKEN 未設定のため通知なし'); return; }
  const owner = repo.split('/')[0];
  const safe = (s) => String(s).replace(/@/g, '＠').replace(/[\r\n]/g, ' ');
  const lines = newItems.map((x) => `- ${x.date.slice(5).replace('-', '/')} ${x.time}【${x.kind}】${x.code ? x.code + ' ' : ''}${safe(x.name)}：${safe(x.title)}${x.pdf ? `\n  ${x.pdf}` : ''}`);
  const body = `@${owner}\nTDnetに新しいTOB関連の開示が出ました。\n\n${lines.join('\n')}\n\nアプリ: https://${owner}.github.io/${repo.split('/')[1]}/`;
  const first = newItems[0];
  const title = `TOB速報${newItems.length > 1 ? `（${newItems.length}件）` : ''}: ${safe(first.name)}【${first.kind}】`.slice(0, 200);
  const res = await fetch(`https://api.github.com/repos/${repo}/issues`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'tob-tracker' },
    body: JSON.stringify({ title, body }),
    signal: AbortSignal.timeout(20000),
  });
  console.log(res.ok ? `通知Issueを作成しました（${newItems.length}件）` : `通知Issueの作成に失敗: HTTP ${res.status}`);
}

(async () => {
  const today = jstDate(0);
  const yesterday = jstDate(-1);
  // 今日は毎回、昨日は未取得なら1回だけ（夜遅い開示の取りこぼし防止）
  const dates = store.done[yesterday] ? [today] : [yesterday, today];
  const newItems = [];
  for (const date of dates) {
    let rows;
    try { rows = await fetchDay(date); } catch (e) { console.warn(`${date} 取得失敗: ${e.message}`); continue; }
    let hit = 0;
    for (const r of rows) {
      const kind = kindOf(r.title);
      if (!kind) continue;
      hit++;
      const id = r.pdf ? r.pdf.split('/').pop() : `${date}|${r.time}|${r.code}|${r.title}`;
      if (known.has(id)) continue;
      const item = { id, date, time: r.time, code: r.code, name: r.name, title: r.title, pdf: r.pdf, kind, self: /自己株式/.test(r.title) };
      store.items.push(item); known.add(id);
      newItems.push(item);
    }
    console.log(`TDnet ${date}: 全開示${rows.length}件 / TOB関連${hit}件`);
    if (date !== today) store.done[date] = true;
  }

  // 古いものを整理
    for (const x of store.items) x.kind = kindOf(x.title) || x.kind; // 分類ルール変更を既存分にも反映
  const cutoff = jstDate(-KEEP_DAYS);
  store.items = store.items.filter((x) => x.date >= cutoff).sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time));
  for (const k of Object.keys(store.done)) if (k < cutoff) delete store.done[k];
  store.updatedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(DATA_PATH), { recursive: true });
  fs.writeFileSync(DATA_PATH, JSON.stringify(store, null, 1));

  const toNotify = newItems.filter((x) => !x.self);
  if (firstRun) console.log(`初回のため通知はしません（TOB関連${newItems.length}件を登録）`);
  else if (toNotify.length) await notify(toNotify);
  else console.log('新しいTOB関連の開示はありません');
})();
