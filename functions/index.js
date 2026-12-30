// VV DOUBLE · IG WALL 首頁社群牆 · Cloud Function
// 後台網頁 → 這裡（Meta / Shopline Token 存在 Realtime Database，前端讀不到）→ Instagram Graph API / Shopline
// 前台 embed.js 直接讀 Realtime Database 的 /igwall/public（公開唯讀），不經過這裡；只有點擊統計會 POST 進來
const { onRequest } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { defineSecret } = require("firebase-functions/params");
const SHOPLINE_TOKEN = defineSecret("SHOPLINE_TOKEN"); // 與官網批次中心、FB 貼文工具共用
const admin = require("firebase-admin");

admin.initializeApp();

const VERSION = "2026-12-30b";
const GRAPH = "https://graph.facebook.com/v21.0";
const SL = "https://open.shopline.io/v1";
const MEDIA_FIELDS = "id,media_type,media_url,thumbnail_url,permalink,caption,timestamp,like_count,comments_count,children{id,media_type,media_url,thumbnail_url}";
const TAG_FIELDS = "id,media_type,media_url,thumbnail_url,permalink,caption,timestamp,like_count,comments_count,username";
const MAX_PAGES = 4; // 每次同步最多抓 4 頁 × 50 = 200 則

const ALLOW_ORIGINS = ["https://yuu7073.github.io", "https://www.vvdouble.com", "https://vvdouble.com", "http://localhost", "http://127.0.0.1", "null"];

function cors(req, res) {
  const origin = req.headers.origin || "null";
  const ok = ALLOW_ORIGINS.some((o) => origin === o || origin.startsWith(o + ":"));
  res.set("Access-Control-Allow-Origin", ok ? origin : ALLOW_ORIGINS[0]);
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, X-Sync-Key, Authorization");
  res.set("Access-Control-Max-Age", "3600");
}

const db = () => admin.database();
const root = () => db().ref("/igwall");

async function loadConfig() {
  // 密碼、Meta Token 與 FB 貼文工具共用（/fbpost/config），IG 本身的設定在 /igwall/config
  const [f, g] = await Promise.all([db().ref("/fbpost/config").get(), root().child("config").get()]);
  const fb = f.exists() ? f.val() : {};
  const ig = g.exists() ? g.val() : {};
  let shoplineToken = fb.shoplineToken || "";
  if (!shoplineToken) { try { shoplineToken = SHOPLINE_TOKEN.value(); } catch (e) {} }
  return { password: fb.password || "", metaToken: fb.metaToken || "", pageId: fb.pageId || "", syncKey: fb.syncKey || "", shoplineToken, ig };
}

// ---------- Meta ----------
async function fbGet(token, path, params = {}) {
  const u = new URL(path.startsWith("http") ? path : GRAPH + path);
  Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, v));
  if (!u.searchParams.get("access_token")) u.searchParams.set("access_token", token);
  const r = await fetch(u);
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error("Meta " + (j.error ? j.error.message : r.status));
  return j;
}

async function resolveIgUser(cfg) {
  if (!cfg.metaToken || !cfg.pageId) throw new Error("尚未設定 Meta（請先在 FB 貼文工具換 Token）");
  const j = await fbGet(cfg.metaToken, "/" + cfg.pageId, { fields: "instagram_business_account{id,username,profile_picture_url,followers_count}" });
  const ig = j.instagram_business_account;
  if (!ig || !ig.id) throw new Error("這個粉專沒有連結 Instagram 商業帳號，或 Token 沒有 instagram_basic 權限");
  await root().child("config").update({ igUserId: ig.id, igUsername: ig.username || "", igAvatar: ig.profile_picture_url || "", igFollowers: ig.followers_count || 0, igConnectedAt: Date.now() });
  return ig;
}

function trimMedia(m, src, user) {
  return {
    id: m.id,
    src: src || "own",
    user: m.username || user || "",
    type: m.media_type,
    url: m.media_url || "",
    thumb: m.media_type === "VIDEO" ? (m.thumbnail_url || "") : (m.media_url || ""),
    link: m.permalink || "",
    caption: m.caption || "",
    ts: m.timestamp ? Date.parse(m.timestamp) : 0,
    likes: m.like_count || 0,
    comments: m.comments_count || 0,
    children: m.children && m.children.data ? m.children.data.map((c) => ({ id: c.id, type: c.media_type, url: c.media_url || "", thumb: c.media_type === "VIDEO" ? (c.thumbnail_url || "") : (c.media_url || "") })) : null,
  };
}

async function syncMedia(cfg) {
  let igId = cfg.ig.igUserId;
  if (!igId) igId = (await resolveIgUser(cfg)).id;
  const all = [];
  let next = null;
  for (let p = 0; p < MAX_PAGES; p++) {
    const j = next ? await fbGet(cfg.metaToken, next) : await fbGet(cfg.metaToken, "/" + igId + "/media", { fields: MEDIA_FIELDS, limit: 50 });
    (j.data || []).forEach((m) => all.push(trimMedia(m, "own", cfg.ig.igUsername)));
    next = j.paging && j.paging.next;
    if (!next) break;
  }
  if (!all.length) throw new Error("IG 沒有回傳任何貼文");
  // 顧客標記的貼文（需要 instagram_manage_comments 權限；沒有就跳過，不影響自己的貼文）
  let tagged = 0, tagErr = null;
  try {
    next = null;
    for (let p = 0; p < MAX_PAGES; p++) {
      const j = next ? await fbGet(cfg.metaToken, next) : await fbGet(cfg.metaToken, "/" + igId + "/tags", { fields: TAG_FIELDS, limit: 50 });
      (j.data || []).forEach((m) => { if (m.media_url || m.thumbnail_url) { all.push(trimMedia(m, "tag")); tagged++; } });
      next = j.paging && j.paging.next;
      if (!next) break;
    }
  } catch (e) { tagErr = e.message; console.warn("tags", e.message); }
  const up = {};
  all.forEach((m) => { up["media/" + m.id] = m; });
  up["syncLog"] = { at: Date.now(), ok: true, count: all.length, tagged, tagError: tagErr, error: null };
  await root().update(up);
  await autoFillHome();
  // 已發布的內容牆要跟著換新網址（IG 圖片網址會過期）
  await renderPublic();
  return all.length;
}

// ---------- 公開資料（前台讀的）----------
function pubItem(m) {
  if (!m) return null;
  return { id: m.id, type: m.type, url: m.url, thumb: m.thumb, link: m.link, caption: (m.caption || "").slice(0, 600), likes: m.likes || 0, ts: m.ts || 0, children: m.children || null, user: m.user || "", src: m.src || "own" };
}

// 自動更新：牆上固定放最新的自家貼文（釘選的留在原位、手動移除的不再放回），每次同步後重算
async function autoFillHome() {
  const [cs, ms] = await Promise.all([root().child("config/home").get(), root().child("media").get()]);
  const home = cs.exists() ? cs.val() : {};
  if (!home.auto) return false;
  const media = ms.exists() ? ms.val() : {};
  const cols = home.cols || { d: 6, r: 3, m: 3, mr: 4 };
  const need = Math.max((cols.d || 6) * (cols.r || 3), (cols.m || 3) * (cols.mr || 4));
  const pins = (home.pins || []).filter((id) => media[id]);
  const hide = new Set(home.hide || []);
  const cur = home.items || [];
  const fixed = {}; cur.forEach((id, i) => { if (pins.includes(id)) fixed[i] = id; });
  const rest = Object.values(media).filter((m) => m.src !== "tag" && !hide.has(m.id) && !pins.includes(m.id)).sort((a, b) => (b.ts || 0) - (a.ts || 0)).map((m) => m.id);
  const out = [];
  for (let i = 0; i < need && (rest.length || Object.keys(fixed).some((k) => Number(k) >= i)); i++) out.push(fixed[i] !== undefined ? fixed[i] : rest.shift());
  const items = out.filter(Boolean);
  if (JSON.stringify(items) === JSON.stringify(cur)) return false;
  await root().child("config/home").update({ items, autoAt: Date.now() });
  return true;
}

async function renderPublic() {
  const [cs, ms] = await Promise.all([root().child("config").get(), root().child("media").get()]);
  const cfg = cs.exists() ? cs.val() : {};
  const media = ms.exists() ? ms.val() : {};
  const pick = (ids) => (ids || []).map((id) => pubItem(media[id])).filter(Boolean);
  const home = cfg.home || {};
  const flt = cfg.float || {};
  const products = cfg.products || {};
  const pub = {
    home: { on: home.on !== false, title: home.title == null ? "FOLLOW US" : home.title, handle: cfg.igUsername || "", cols: home.cols || { d: 6, r: 3, m: 3, mr: 4 }, items: pick(home.items), at: Date.now() },
    float: { on: !!flt.on && !!flt.mediaId, pos: flt.pos || "br", size: flt.size || "m", autoplay: !!flt.autoplay, pages: flt.pages || "all", media: pubItem(media[flt.mediaId]), at: Date.now() },
    products: {},
  };
  Object.entries(products).forEach(([pid, p]) => {
    const items = pick(p.items);
    if (items.length) pub.products[pid] = { pos: p.pos || "cart", items, at: Date.now() };
  });
  await root().child("public").set(pub);
  return pub;
}

// ---------- Shopline ----------
async function slFetch(token, path) {
  const r = await fetch(SL + path, { headers: { Authorization: "Bearer " + token, Accept: "application/json" } });
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
}
const SL_FIELDS = "&fields[]=items.id&fields[]=items.title_translations&fields[]=items.status&fields[]=items.medias&fields[]=items.variations&fields[]=items.sku&fields[]=items.created_at";
function slProduct(it) {
  const v = it.variations || [];
  const img = (it.medias || [])[0];
  return {
    id: it.id,
    title: (it.title_translations || {})["zh-hant"] || "",
    status: it.status,
    sku: (v[0] || {}).sku || it.sku || "",
    image: img && img.images ? ((img.images["200x"] && img.images["200x"].url) || (img.images.original && img.images.original.url) || "") : "",
    createdAt: it.created_at || "",
  };
}

// ---------- IG 成效（限動／貼文／Reels／帳號），每小時存一次 ----------
// 限動 24 小時後就讀不到數字，所以每小時覆寫，最後一次存到的就是最終值
const MKT_PROJECT = "vvdouble-main"; // 行銷排程工具的 Firebase 專案（用它的登入身分讀成效）
let mktApp = null;
const twDay = (ms) => new Date(ms + 8 * 3600e3).toISOString().slice(0, 10);
function insVals(j) {
  const o = {};
  ((j && j.data) || []).forEach((d) => { o[d.name] = d.total_value ? d.total_value.value : (d.values && d.values[0] ? d.values[0].value : 0); });
  return o;
}
async function insGet(token, id, sets) {
  // 依序試幾組指標（不同類型支援的指標不同），回第一組成功的
  let err = null;
  for (const m of sets) { try { return insVals(await fbGet(token, "/" + id + "/insights", { metric: m })); } catch (e) { err = e; } }
  throw err;
}
async function syncInsights(cfg) {
  let igId = cfg.ig.igUserId;
  if (!igId) igId = (await resolveIgUser(cfg)).id;
  const t = cfg.metaToken, now = Date.now(), up = {};
  let nStory = 0, nMedia = 0; const errs = [];
  // 限動
  try {
    const st = await fbGet(t, "/" + igId + "/stories", { fields: "id,media_type,media_url,thumbnail_url,permalink,timestamp", limit: 100 });
    for (const m of st.data || []) {
      try {
        const v = await insGet(t, m.id, ["reach,views,replies,shares,total_interactions,navigation,follows,profile_visits", "reach,views,replies,shares,total_interactions"]);
        const ts = m.timestamp ? Date.parse(m.timestamp) : now;
        const base = "insights/items/" + m.id + "/";
        Object.entries({ id: m.id, kind: "story", type: m.media_type || "", ts, day: twDay(ts), link: m.permalink || "", thumb: m.media_type === "VIDEO" ? (m.thumbnail_url || "") : (m.media_url || ""), thumbAt: now,
          views: v.views || 0, reach: v.reach || 0, replies: v.replies || 0, shares: v.shares || 0, inter: v.total_interactions || 0, nav: v.navigation || 0, follows: v.follows || 0, pv: v.profile_visits || 0, at: now }).forEach(([k, x]) => { up[base + k] = x; });
        nStory++;
      } catch (e) { errs.push("story " + e.message); }
    }
  } catch (e) { errs.push("stories " + e.message); }
  // 貼文與 Reels（最近 30 天）
  try {
    const md = await fbGet(t, "/" + igId + "/media", { fields: "id,media_type,media_product_type,timestamp,permalink,caption,thumbnail_url,media_url,like_count,comments_count", limit: 60 });
    for (const m of md.data || []) {
      const ts = m.timestamp ? Date.parse(m.timestamp) : 0;
      if (now - ts > 30 * 86400e3) continue;
      try {
        const v = await insGet(t, m.id, ["reach,views,likes,comments,shares,saved,total_interactions,follows,profile_visits", "reach,views,likes,comments,shares,saved,total_interactions", "reach,likes,comments,shares,saved,total_interactions"]);
        const base = "insights/items/" + m.id + "/";
        Object.entries({ id: m.id, kind: m.media_product_type === "REELS" ? "reel" : "post", type: m.media_type || "", ts, day: twDay(ts), link: m.permalink || "", caption: (m.caption || "").slice(0, 80), thumb: m.media_type === "VIDEO" ? (m.thumbnail_url || "") : (m.media_url || ""), thumbAt: now,
          views: v.views || 0, reach: v.reach || 0, likes: v.likes != null ? v.likes : (m.like_count || 0), comments: v.comments != null ? v.comments : (m.comments_count || 0), shares: v.shares || 0, saved: v.saved || 0, inter: v.total_interactions || 0, follows: v.follows || 0, pv: v.profile_visits || 0, at: now }).forEach(([k, x]) => { up[base + k] = x; });
        // Reels 專屬指標：分開讀，讀不到就不寫（畫面顯示「—」），不影響上面的數字
        if (m.media_product_type === "REELS") {
          await Promise.all([["avgWatch", "ig_reels_avg_watch_time"], ["skip", "reels_skip_rate"], ["reposts", "reposts"]].map(async ([key, metric]) => {
            try { const x = insVals(await fbGet(t, "/" + m.id + "/insights", { metric }))[metric]; if (x != null) up[base + key] = x; } catch (e) { errs.push(metric + " " + e.message); }
          }));
        }
        nMedia++;
      } catch (e) { errs.push("media " + e.message); }
    }
  } catch (e) { errs.push("medialist " + e.message); }
  // 帳號（今天與昨天，台灣時間）
  try {
    const acct = await fbGet(t, "/" + igId, { fields: "followers_count,media_count" });
    const today = twDay(now);
    for (const off of [0, 1]) {
      const day = twDay(now - off * 86400e3);
      const start = Math.floor((Date.parse(day + "T00:00:00+08:00")) / 1000);
      const end = off === 0 ? Math.floor(now / 1000) : start + 86400;
      try {
        const v = insVals(await fbGet(t, "/" + igId + "/insights", { metric: "reach,views,total_interactions,accounts_engaged,profile_links_taps", period: "day", metric_type: "total_value", since: start, until: end }));
        const base = "insights/days/" + day + "/";
        Object.entries({ views: v.views || 0, reach: v.reach || 0, inter: v.total_interactions || 0, engaged: v.accounts_engaged || 0, linkTaps: v.profile_links_taps || 0, at: now }).forEach(([k, x]) => { up[base + k] = x; });
      } catch (e) { errs.push("acct " + e.message); }
    }
    up["insights/days/" + today + "/followers"] = acct.followers_count || 0;
  } catch (e) { errs.push("account " + e.message); }
  up["insights/log"] = { at: now, stories: nStory, media: nMedia, errors: errs.slice(0, 8), ok: !errs.length };
  await root().update(up);
  return { stories: nStory, media: nMedia, errors: errs };
}
// ---------- Reels 成效存進 Google 試算表（給「IG 影片成效」儀表板讀）----------
// 用這個 Function 自己的服務帳號寫入，不需要金鑰；試算表要分享給該帳號。
// 「最新數字」每小時整頁覆寫；「每日成效」每天 10 點後第一次執行時加一次，當天已有紀錄就跳過。
const REEL_SHEET = "1jJl-l5MhKOU6T-5Z51T3anxiUpPFrFT8vY5uF_ZlJEE";
const REEL_ROWS = 100; // 固定寫滿，不足的補空白，舊資料才不會殘留
const REEL_HEAD = ["更新時間", "發布時間", "發布第幾天", "影片", "連結", "瀏覽次數", "觸及人數", "平均觀看時間", "略過率", "按讚", "留言", "分享", "儲存", "轉發", "影片編號"];
const twStamp = (ms) => new Date(ms + 8 * 3600e3).toISOString().slice(0, 16).replace("T", " ");
function reelRows(items, now) {
  const num = (x, d) => (x == null || !Number.isFinite(Number(x)) ? "" : d == null ? Number(x) : Number(Number(x).toFixed(d)));
  return items.filter((m) => m && m.kind === "reel" && m.ts && now - m.ts <= 30 * 86400e3).sort((a, b) => b.ts - a.ts).slice(0, REEL_ROWS).map((m) => [
    twStamp(m.at || now), twStamp(m.ts), Math.floor((now - m.ts) / 86400e3),
    Array.from(String(m.caption || "（沒有文字）").replace(/\s+/g, " ")).slice(0, 24).join(""), String(m.link || "").split("?")[0],
    num(m.views), num(m.reach), num(m.avgWatch == null ? null : m.avgWatch / 1000, 1), num(m.skip, 1),
    num(m.likes), num(m.comments), num(m.shares), num(m.saved), num(m.reposts), "id" + m.id]);
}
async function saveReelSheet(now = Date.now()) {
  const { GoogleAuth } = require("google-auth-library");
  const client = await new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/spreadsheets"] }).getClient();
  const call = async (path, method, data) => (await client.request({ url: "https://sheets.googleapis.com/v4/spreadsheets/" + REEL_SHEET + path, method, timeout: 20000, data })).data;
  const api = (path, method, values) => call("/values/" + path, method, values ? { values } : undefined);
  const is = await root().child("insights/items").get();
  const rows = reelRows(Object.values(is.exists() ? is.val() : {}), now);
  if (!rows.length) return 0;
  const full = rows.concat(Array.from({ length: REEL_ROWS - rows.length }, () => Array(15).fill("")));
  const tabs = ((await call("?fields=sheets.properties.title", "GET")).sheets || []).map((x) => x.properties.title);
  if (!tabs.includes("最新數字")) await call(":batchUpdate", "POST", { requests: [{ addSheet: { properties: { title: "最新數字", gridProperties: { rowCount: 200, columnCount: 15, frozenRowCount: 1 } } } }] });
  await api(encodeURIComponent("最新數字!A1:O" + (REEL_ROWS + 1)) + "?valueInputOption=RAW", "PUT", [REEL_HEAD, ...full]);
  const today = twDay(now);
  if (Number(twStamp(now).slice(11, 13)) >= 10) {
    const days = (await api(encodeURIComponent("每日成效!A:A") + "?valueRenderOption=FORMATTED_VALUE", "GET")).values || [];
    if (!days.some((r) => r[0] === today)) await api(encodeURIComponent("每日成效!A:O") + ":append?valueInputOption=RAW&insertDataOption=INSERT_ROWS", "POST", rows.map((r) => [today, ...r.slice(1)]));
  }
  return rows.length;
}
// 行銷排程工具的登入者（vvdouble-main）才能讀成效：驗證登入憑證，再確認信箱在成員名單
async function mktUser(req) {
  const h = req.get("Authorization") || "";
  const tok = h.startsWith("Bearer ") ? h.slice(7) : "";
  if (!tok) return null;
  if (!mktApp) mktApp = admin.initializeApp({ projectId: MKT_PROJECT }, "mkt");
  const dec = await mktApp.auth().verifyIdToken(tok);
  const email = String(dec.email || "").toLowerCase();
  if (!email) return null;
  const r = await fetch("https://firestore.googleapis.com/v1/projects/" + MKT_PROJECT + "/databases/(default)/documents/mkt_settings/people", { headers: { Authorization: "Bearer " + tok } });
  const j = await r.json().catch(() => ({}));
  const vals = (((j.fields || {}).list || {}).arrayValue || {}).values || [];
  const hit = vals.map((v) => (v.mapValue || {}).fields || {}).find((f) => String((f.email || {}).stringValue || "").toLowerCase() === email);
  if (!hit) return null;
  return { email, name: (hit.name || {}).stringValue || "", role: (hit.role || {}).stringValue || "staff" };
}
async function readInsights(body) {
  const days = Math.min(120, Math.max(1, Number(body.days) || 45));
  const since = Date.now() - days * 86400e3;
  const [is, ds, ls] = await Promise.all([root().child("insights/items").get(), root().child("insights/days").get(), root().child("insights/log").get()]);
  const items = Object.values(is.exists() ? is.val() : {}).filter((m) => (m.ts || 0) >= since);
  const dayMap = ds.exists() ? ds.val() : {};
  const sinceDay = twDay(since);
  const outDays = {}; Object.keys(dayMap).forEach((d) => { if (d >= sinceDay) outDays[d] = dayMap[d]; });
  return { items, days: outDays, log: ls.exists() ? ls.val() : null };
}

// ---------- 主程式 ----------
exports.igwall = onRequest(
  { region: "asia-east1", memory: "512MiB", timeoutSeconds: 120, cors: false, secrets: [SHOPLINE_TOKEN] },
  async (req, res) => {
    cors(req, res);
    if (req.method === "OPTIONS") return res.status(204).send("");
    if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
    const body = req.body || {};
    const action = body.action;
    if (action === "version") return res.json({ version: VERSION, sha: "__GIT_SHA__" });

    // 前台點擊統計：不用密碼，只接受官網網域
    if (action === "track") {
      const origin = req.headers.origin || "";
      if (!/vvdouble\.com$|localhost|127\.0\.0\.1/.test(origin) && origin !== "null") return res.status(403).json({ error: "forbidden" });
      // ev：view 曝光（整面牆一次送多個 id）/ open 點開 / play 播放 / link 點 IG 連結 / dwell 停留秒數
      const ev = ["view", "open", "play", "link", "dwell"].includes(body.ev) ? body.ev : "open";
      const ctx = ["home", "float", "product"].includes(body.ctx) ? body.ctx : "home";
      const pid = /^[0-9a-f]{24}$/i.test(String(body.pid || "")) ? String(body.pid).toLowerCase() : "";
      const day = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
      const inc = admin.database.ServerValue.increment(1);
      const up = {};
      if (ev === "dwell") {
        const sec = Math.min(1800, Math.max(0, Math.round(Number(body.sec) || 0)));
        if (!sec) return res.json({ ok: true });
        up[`stats/day/${day}/${ctx}_dwell_s`] = admin.database.ServerValue.increment(sec); up[`stats/day/${day}/${ctx}_dwell_n`] = inc;
        if (pid) { up[`stats/day/${day}/p/${pid}/dwell_s`] = admin.database.ServerValue.increment(sec); up[`stats/day/${day}/p/${pid}/dwell_n`] = inc; }
        await root().update(up);
        return res.json({ ok: true });
      }
      const ids = (Array.isArray(body.ids) ? body.ids : [body.mediaId]).map((x) => String(x || "").replace(/[^0-9]/g, "")).filter(Boolean).slice(0, 60);
      if (!ids.length) return res.status(400).json({ error: "mediaId" });
      ids.forEach((id) => {
        up[`stats/media/${id}/${ev}`] = inc; up[`stats/media/${id}/${ctx}_${ev}`] = inc;
        up[`stats/day/${day}/m/${id}/${ev}`] = inc; up[`stats/day/${day}/m/${id}/${ctx}_${ev}`] = inc;
      });
      // 牆的曝光算一次（不乘以格數）
      const n = ev === "view" ? 1 : ids.length;
      up[`stats/day/${day}/${ev}`] = admin.database.ServerValue.increment(n);
      up[`stats/day/${day}/${ctx}_${ev}`] = admin.database.ServerValue.increment(n);
      if (pid) up[`stats/day/${day}/p/${pid}/${ev}`] = admin.database.ServerValue.increment(n);
      await root().update(up);
      return res.json({ ok: true });
    }

    const cfg = await loadConfig();
    // 成效：行銷排程工具用登入憑證讀（不需要工具密碼）
    if (action === "insights" && (req.get("Authorization") || "")) {
      try {
        const u = await mktUser(req);
        if (!u) return res.status(403).json({ error: "此帳號沒有權限" });
        if (body.refresh && u.role === "admin") { try { await syncInsights(cfg); } catch (e) { console.error("refresh", e); } }
        return res.json(Object.assign({ ok: true, role: u.role }, await readInsights(body)));
      } catch (e) { console.error("insights", e); return res.status(401).json({ error: "登入驗證失敗" }); }
    }
    // 後台所有操作：用行銷排程打卡板的登入（vvdouble-main）驗證，信箱必須在成員名單；不再用共用密碼
    const sk = req.get("X-Sync-Key") || "";
    const viaSync = action === "sync" && cfg.syncKey && sk === cfg.syncKey;
    let user = null;
    if (!viaSync) {
      try { user = await mktUser(req); } catch (e) { console.warn("auth", e.message); return res.status(401).json({ error: "登入驗證失敗，請重新登入" }); }
      if (!user) return res.status(403).json({ error: "此帳號沒有權限" });
    }
    if (action === "me") return res.json({ ok: true, email: user.email, name: user.name, role: user.role });

    try {
      switch (action) {
        case "status": {
          const [ls, ms, ps] = await Promise.all([root().child("syncLog").get(), root().child("media").get(), root().child("public").get()]);
          const media = ms.exists() ? ms.val() : {};
          const pub = ps.exists() ? ps.val() : {};
          return res.json({
            version: VERSION,
            meta: !!(cfg.metaToken && cfg.pageId),
            ig: { userId: cfg.ig.igUserId || "", username: cfg.ig.igUsername || "", avatar: cfg.ig.igAvatar || "", followers: cfg.ig.igFollowers || 0 },
            sync: ls.exists() ? ls.val() : null,
            mediaCount: Object.keys(media).length,
            config: { home: cfg.ig.home || {}, float: cfg.ig.float || {}, products: cfg.ig.products || {} },
            publishedAt: { home: pub.home ? pub.home.at : 0, float: pub.float ? pub.float.at : 0 },
            productCount: pub.products ? Object.keys(pub.products).length : 0,
          });
        }
        case "igConnect": {
          const ig = await resolveIgUser(cfg);
          cfg.ig.igUserId = ig.id;
          const n = await syncMedia(cfg);
          return res.json({ ok: true, ig, count: n });
        }
        case "sync": {
          try {
            const n = await syncMedia(cfg);
            return res.json({ ok: true, count: n });
          } catch (e) {
            await root().child("syncLog").update({ at: Date.now(), ok: false, error: e.message });
            throw e;
          }
        }
        case "media": {
          const s = await root().child("media").get();
          const list = Object.values(s.exists() ? s.val() : {}).sort((a, b) => (b.ts || 0) - (a.ts || 0));
          return res.json({ items: list.map((m) => ({ id: m.id, type: m.type, thumb: m.thumb, url: m.type === "VIDEO" ? m.url : "", link: m.link, caption: (m.caption || "").slice(0, 160), ts: m.ts, likes: m.likes, comments: m.comments, n: m.children ? m.children.length : 1, src: m.src || "own", user: m.user || "" })) });
        }
        case "saveHome": {
          const h = body.home || {};
          const items = Array.isArray(h.items) ? h.items.map(String).filter(Boolean).slice(0, 60) : [];
          const pins = Array.isArray(h.pins) ? h.pins.map(String).filter((id) => items.includes(id)) : [];
          const hide = Array.isArray(h.hide) ? h.hide.map(String).filter(Boolean).slice(0, 500) : [];
          const cols = h.cols || {};
          const clamp = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d; };
          await root().child("config/home").set({ on: h.on !== false, title: String(h.title == null ? "FOLLOW US" : h.title).slice(0, 60), items, pins, hide, auto: !!h.auto, cols: { d: clamp(cols.d, 2, 8, 6), r: clamp(cols.r, 1, 6, 3), m: clamp(cols.m, 1, 4, 3), mr: clamp(cols.mr, 1, 8, 4) }, updatedAt: Date.now(), by: String(body.by || "").slice(0, 40) });
          return res.json({ ok: true });
        }
        case "saveFloat": {
          const f = body.float || {};
          await root().child("config/float").set({ on: !!f.on, mediaId: String(f.mediaId || ""), pos: f.pos === "bl" ? "bl" : "br", size: ["s", "m", "l"].includes(f.size) ? f.size : "m", autoplay: !!f.autoplay, pages: f.pages === "home" ? "home" : "all", updatedAt: Date.now(), by: String(body.by || "").slice(0, 40) });
          return res.json({ ok: true });
        }
        case "saveProduct": {
          // body.ids = 要套用的商品 id 陣列（同色款一起套用時會有多個）
          const ids = (Array.isArray(body.ids) ? body.ids : [body.productId]).map((x) => String(x || "")).filter((x) => /^[0-9a-f]{24}$/i.test(x));
          if (!ids.length) return res.status(400).json({ error: "productId" });
          const items = Array.isArray(body.items) ? body.items.map(String).filter(Boolean).slice(0, 3) : [];
          const pos = ["cart", "desc", "float"].includes(body.pos) ? body.pos : "cart";
          const up = {};
          ids.forEach((id) => { up["config/products/" + id] = items.length ? { items, pos, title: String(body.title || "").slice(0, 120), sku: String(body.sku || "").slice(0, 40), updatedAt: Date.now(), by: String(body.by || "").slice(0, 40) } : null; });
          await root().update(up);
          return res.json({ ok: true, ids });
        }
        case "publish": {
          await autoFillHome();
          const pub = await renderPublic();
          return res.json({ ok: true, home: pub.home.items.length, float: pub.float.on, products: Object.keys(pub.products).length });
        }
        case "shoplineSearch": {
          if (!cfg.shoplineToken) return res.status(400).json({ error: "尚未設定 Shopline Token" });
          const q = String(body.query || "").trim();
          const page = Math.max(1, Number(body.page || 1));
          let items = [];
          if (!q) {
            const r = await slFetch(cfg.shoplineToken, `/products?per_page=40&page=${page}&sort_by=created_at&order_by=desc${SL_FIELDS}`);
            items = (r.body && r.body.items) || [];
          } else {
            const r1 = await slFetch(cfg.shoplineToken, `/products/search?query=${encodeURIComponent(q)}&per_page=40${SL_FIELDS}`);
            items = (r1.body && r1.body.items) || [];
            if (/^[0-9A-Z]{4,}$/i.test(q)) {
              const r2 = await slFetch(cfg.shoplineToken, `/products?sku=${encodeURIComponent(q)}&per_page=40${SL_FIELDS}`);
              const seen = new Set(items.map((i) => i.id));
              ((r2.body && r2.body.items) || []).forEach((m) => { if (!seen.has(m.id)) items.push(m); });
            }
          }
          const list = items.map(slProduct);
          if (/^[0-9A-Z]{4,}$/i.test(q)) { const pre = q.toUpperCase(); list.sort((a, b) => (b.sku.toUpperCase().startsWith(pre) ? 1 : 0) - (a.sku.toUpperCase().startsWith(pre) ? 1 : 0)); }
          return res.json({ items: list, page });
        }
        case "stats": {
          // 只回最近 90 天的每日資料（含每則貼文）
          const since = new Date(Date.now() + 8 * 3600e3 - 90 * 86400e3).toISOString().slice(0, 10);
          const ds = await root().child("stats/day").orderByKey().startAt(since).get();
          return res.json({ day: ds.exists() ? ds.val() : {} });
        }
        case "insights": {
          if (body.refresh) await syncInsights(cfg);
          return res.json(Object.assign({ ok: true }, await readInsights(body)));
        }
        case "resetStats": {
          // 清空全部成效資料，只有管理者
          if (!user || user.role !== "admin") return res.status(403).json({ error: "只有管理者可以清空成效" });
          await root().child("stats").remove();
          return res.json({ ok: true, at: Date.now() });
        }
        default:
          return res.status(400).json({ error: "unknown action " + action });
      }
    } catch (e) {
      console.error(action, e);
      return res.status(500).json({ error: e.message || String(e) });
    }
  }
);

// 每小時同步 IG 貼文並更新已發布的內容牆（IG 圖片網址會過期）
exports.igwallSync = onSchedule({ schedule: "23 * * * *", timeZone: "Asia/Taipei", region: "asia-east1", memory: "512MiB", timeoutSeconds: 300 }, async () => {
  const cfg = await loadConfig();
  if (!cfg.metaToken || !cfg.pageId) return;
  try { await syncMedia(cfg); } catch (e) { console.error("igwallSync", e); await root().child("syncLog").update({ at: Date.now(), ok: false, error: e.message }); }
  try { await syncInsights(cfg); } catch (e) { console.error("igwallInsights", e); await root().child("insights/log").update({ at: Date.now(), ok: false, errors: [String(e.message)] }); }
  // 試算表寫不進去也不影響上面的同步
  try { console.log("igwallReelSheet", await saveReelSheet()); } catch (e) { console.error("igwallReelSheet", e.message); }
});
