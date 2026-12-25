'use strict';
/**
 * 地球秘境 · 学考中心 —— 独立服务端（零第三方依赖）
 *
 * 启动：node server.js        （PORT 默认 3200）
 * 环境变量见 .env.example
 *
 * 设计要点：
 *   · 零依赖：只用 Node 内置模块；数据层用 Node 22 内置 node:sqlite（不可用时自动降级 JSON 文件）
 *   · 答案不下发：/api/xuekao/map 只下发题干与选项，ans/why 仅在 /api/kp/check 判分后返回
 *   · 名单制登录：学号 + 姓名必须在名单内（data/private/roster.json，可用 GEO_ROSTER 指向外部文件）
 *   · 令牌：HMAC-SHA256(学号) 截 24 位，密钥由名单 + SECRET 派生；只认本人
 *   · 达标规则：同一考点连续答对 need 次（必考核心/常考基础 2 次，一般了解 1 次）即点亮「已过」
 *   · 间隔复习：答对间隔 1/3/7/14/30 天，答错归零并 1 天后回炉
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = process.env.GEO_DATA_DIR ? path.resolve(process.env.GEO_DATA_DIR) : path.join(ROOT, 'data');
const PRIVATE_DIR = path.join(DATA_DIR, 'private');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const PORT = Number(process.env.PORT || process.argv[2] || 3200) || 3200;
const HOST = process.env.HOST || '0.0.0.0';
/* 在线演示免登录开关：仅当启动参数带 DEMO_MODE=1 时开启；
   GitHub 源码默认不带，保持名单制登录（真实课堂不受影响）。 */
const DEMO_MODE = /^(1|true|yes)$/i.test(process.env.DEMO_MODE || '');
function demoAccount() {
  const e = ROSTER.entries().next().value;
  return e ? { sid: String(e[0]), name: e[1] && e[1].name } : null;
}


/* ═══════════════ 数据层：SQLite（自动降级 JSON） ═══════════════ */
const STORE = require('./store_sqlite.js');
const DB_FILE = path.join(DATA_DIR, 'xuekao.db');
const DB_INIT = STORE.init(DB_FILE);
const REVIEW_FILE = path.join(DATA_DIR, 'review.json');

const MEM = { review: {} };
const STORE_FILES = { review: REVIEW_FILE };

function loadStore(name, file) {
  if (STORE.isReady()) {
    try {
      const fromDb = STORE.loadAll(name);
      if (fromDb && Object.keys(fromDb).length > 0) { MEM[name] = fromDb; return; }
      if (fs.existsSync(file)) {
        const j = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
        MEM[name] = j;
        if (Object.keys(j).length > 0) {
          STORE.saveAll(name, j);
          try { fs.copyFileSync(file, file + '.migrated'); } catch (e) { /* ignore */ }
          console.log('[store] 已迁移 ' + path.basename(file) + ' → xuekao.db（' + Object.keys(j).length + ' 条）');
        }
        return;
      }
    } catch (e) { console.warn('[store] SQLite 读取失败，回退 JSON：' + e.message); }
  }
  try { MEM[name] = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (e) { MEM[name] = MEM[name] || {}; }
}
loadStore('review', REVIEW_FILE);

const saveTimers = {};
function saveStore(name) {
  if (STORE.isReady()) {
    try { STORE.saveAll(name, MEM[name]); return; } catch (e) { console.warn('[store] 写入失败：' + e.message); }
  }
  if (saveTimers[name]) return;
  saveTimers[name] = setTimeout(() => {
    saveTimers[name] = null;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = STORE_FILES[name] + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(MEM[name], null, 1), 'utf8');
      fs.renameSync(tmp, STORE_FILES[name]);
    } catch (e) { console.warn('[store] JSON 写入失败：' + e.message); }
  }, 1200);
  if (saveTimers[name].unref) saveTimers[name].unref();
}
function flushStoreSync() {
  if (saveTimers.review) { clearTimeout(saveTimers.review); saveTimers.review = null; }
  if (STORE.isReady()) { try { STORE.saveAll('review', MEM.review); return; } catch (e) { /* ignore */ } }
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(REVIEW_FILE, JSON.stringify(MEM.review, null, 1), 'utf8');
  } catch (e) { /* ignore */ }
}

/* ═══════════════ 名单 ═══════════════ */
const ROSTER_FILE = process.env.GEO_ROSTER ? path.resolve(process.env.GEO_ROSTER) : path.join(PRIVATE_DIR, 'roster.json');
const ROSTER_EXAMPLE = path.join(PRIVATE_DIR, 'roster.example.json');
const ROSTER = new Map();
let ROSTER_COUNT = 0;
let ROSTER_DEMO = false;

function norm(s) { return String(s == null ? '' : s).replace(/[\s　]+/g, '').trim(); }

function loadRoster() {
  ROSTER.clear();
  ROSTER_COUNT = 0;
  let raw = null;
  const tries = [ROSTER_FILE];
  if (!process.env.GEO_ROSTER) tries.push(ROSTER_EXAMPLE);
  let used = '';
  for (const f of tries) {
    try { raw = JSON.parse(fs.readFileSync(f, 'utf8')); used = f; break; } catch (e) { /* next */ }
  }
  if (!raw) {
    console.warn('[roster] 未找到名单文件（' + ROSTER_FILE + '）。请复制 data/private/roster.example.json 为 roster.json 并填入真实名单；当前无法登录。');
    return;
  }
  if (used === ROSTER_EXAMPLE) {
    ROSTER_DEMO = true;
    console.warn('[roster] 未找到 roster.json，使用示例名单（' + ROSTER_EXAMPLE + '）——仅用于本地体验，请勿用于真实课堂。');
  }
  const classes = raw && raw.classes ? raw.classes : raw;
  Object.keys(classes || {}).forEach((cls) => {
    (classes[cls] || []).forEach((item) => {
      let sid, name;
      if (Array.isArray(item)) { sid = item[0]; name = item[1]; } else { sid = item.sid; name = item.name; }
      sid = norm(sid); name = norm(name);
      if (!sid || !name) return;
      ROSTER.set(sid, { name, cls });
      ROSTER_COUNT += 1;
    });
  });
}

function checkRoster(sid, name) {
  const s = norm(sid), n = norm(name);
  if (!s && !n) return { ok: false, reason: '请填写学号和姓名' };
  if (!s) return { ok: false, reason: '请填写学号' };
  if (!n) return { ok: false, reason: '请填写姓名' };
  const rec = ROSTER.get(s);
  if (!rec) return { ok: false, reason: '学号不在名单中，请向老师确认' };
  if (rec.name !== n) return { ok: false, reason: '学号与姓名不一致，请联系老师' };
  return { ok: true, cls: rec.cls, sid: s, name: n };
}

/* ═══════════════ 令牌 ═══════════════ */
let SECRET_CACHE = null;
function getSecret() {
  if (!SECRET_CACHE) {
    SECRET_CACHE = crypto.createHash('sha256')
      .update(JSON.stringify([...ROSTER.entries()]) + '|' + (process.env.SECRET || 'xuekao-center-2026'))
      .digest('hex');
  }
  return SECRET_CACHE;
}
function sign(sid) { return crypto.createHmac('sha256', getSecret()).update(norm(sid)).digest('hex').slice(0, 24); }
function verifyToken(sid, tk) {
  const want = sign(sid);
  const got = String(tk || '');
  if (!got || got.length !== want.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(got)); } catch (e) { return false; }
}

/* ═══════════════ 教师口令 ═══════════════ */
function teacherToken() {
  if (process.env.TEACHER_TOKEN) return String(process.env.TEACHER_TOKEN).trim();
  try {
    const t = fs.readFileSync(path.join(ROOT, 'teacher_token.txt'), 'utf8').trim();
    if (t) return t;
  } catch (e) { /* ignore */ }
  const rnd = 'xk' + crypto.randomBytes(6).toString('hex');
  try { fs.writeFileSync(path.join(ROOT, 'teacher_token.txt'), rnd, 'utf8'); } catch (e) { /* ignore */ }
  return rnd;
}
const TEACHER_TOKEN = teacherToken();
function isTeacher(req, url) {
  const t = req.headers['x-teacher-token'] || url.searchParams.get('token') || '';
  return String(t).trim() === TEACHER_TOKEN;
}

/* ═══════════════ 内容：考点地图 + 图表索引 ═══════════════ */
const MAP = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'content', 'xuekao_map.json'), 'utf8')); }
  catch (e) { console.error('!! 无法读取 content/xuekao_map.json：' + e.message); return { meta: {}, causes: [], chapters: [], summary: {} }; }
})();
const FIGURE_INDEX = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'content', 'figure_index.json'), 'utf8')); }
  catch (e) { return { labels: {}, items: [] }; }
})();
const FIGURE_BY_SRC = new Map((FIGURE_INDEX.items || []).map((f) => [f.src, f]));

/* 考点索引：k → { point, chapter }；题目索引：kp|qid → { q, k, level, r }
   ⚠ 源题 id 在不同考点间会重复（如 l1_1 在 5 个考点各有一道不同的题），
   因此必须用「考点 k + 题号 id」联合定位，不能只用 qid。 */
const POINT_BY_K = new Map();
const QUESTION_BY_KEY = new Map();
let QUESTION_COUNT = 0;
(MAP.chapters || []).forEach((c) => {
  (c.points || []).forEach((p) => {
    POINT_BY_K.set(p.k, { point: p, chapter: c });
    (p.questions || []).forEach((q) => {
      QUESTION_BY_KEY.set(p.k + '|' + String(q.id), { q, k: p.k, level: p.level, r: c.r });
      QUESTION_COUNT += 1;
    });
  });
});

/** 下发给学生的地图：去掉 ans / why（答案只在判分后返回） */
const PUBLIC_MAP = (() => {
  const clone = JSON.parse(JSON.stringify(MAP));
  (clone.chapters || []).forEach((c) => (c.points || []).forEach((p) => (p.questions || []).forEach((q) => { delete q.ans; delete q.why; })));
  return clone;
})();

/* ═══════════════ 学习引擎：间隔复习 + 达标状态 ═══════════════ */
const LADDER = [1, 3, 7, 14, 30];
function nextInterval(reps, ok) {
  if (!ok) return { reps: 0, interval: 1 };
  const r = Math.max(0, Math.min(LADDER.length - 1, reps));
  return { reps: r + 1, interval: LADDER[r] };
}
function dayKey(ts) {
  const d = new Date(ts || Date.now());
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function streakView(sid) {
  const s = MEM.review[sid + '|__streak'] || { days: 0, best: 0, lastDay: '' };
  const today = dayKey();
  const yesterday = dayKey(Date.now() - 86400000);
  let canRepair = false;
  const lastRepair = s.lastRepair || '';
  if ((s.best || 0) >= 3 && s.lastDay && s.lastDay !== today && s.lastDay !== yesterday) {
    if (!lastRepair || (Date.now() - Date.parse(lastRepair + 'T00:00:00')) >= 30 * 86400000) canRepair = true;
  }
  return { days: s.days || 0, best: s.best || 0, lastDay: s.lastDay || '', canRepair, repairs: s.repairs || 0, lastRepair };
}
function recordReview(sid, kp, ok) {
  const key = sid + '|' + kp;
  const prev = MEM.review[key] || { reps: 0, interval: 0, due: 0, right: 0, total: 0 };
  const nxt = nextInterval(prev.reps || 0, ok);
  const now = Date.now();
  MEM.review[key] = {
    reps: nxt.reps, interval: nxt.interval, due: now + nxt.interval * 86400000,
    right: (prev.right || 0) + (ok ? 1 : 0), total: (prev.total || 0) + 1, lastTs: now, lastOk: ok,
  };
  const sk = sid + '|__streak';
  const s = MEM.review[sk] || { days: 0, best: 0, lastDay: '' };
  const today = dayKey(now);
  if (s.lastDay !== today) {
    const y = dayKey(now - 86400000);
    s.days = (s.lastDay === y) ? (s.days || 0) + 1 : 1;
    s.lastDay = today;
    s.best = Math.max(s.best || 0, s.days);
    MEM.review[sk] = s;
  }
  saveStore('review');
  return { next: MEM.review[key], streak: streakView(sid) };
}

const LEVEL_NEED = { core: 2, base: 2, known: 1 };
function stateOfStudent(sid) {
  const state = {};
  POINT_BY_K.forEach(({ point }) => {
    const k = point.k;
    const rec = MEM.review[sid + '|' + k];
    const seen = rec && rec.total ? rec.total : 0;
    const right = rec && rec.right ? rec.right : 0;
    const reps = rec && rec.reps ? rec.reps : 0;
    const lastOk = rec ? !!rec.lastOk : false;
    const need = LEVEL_NEED[point.level] || 2;
    const passed = seen >= need && reps >= need && lastOk;
    const mastery = seen ? Math.round((right / seen) * 100) : 0;
    state[k] = {
      k, status: passed ? 'mastered' : (seen > 0 ? 'learning' : 'new'),
      mastery, seen, right, reps, need, due: rec && rec.due ? rec.due : 0, lastOk,
    };
  });
  return state;
}

/* ═══════════════ 读图三步判分（与主项目 scoreOpenAnswer 同口径的轻量版） ═══════════════ */
function scoreOpenAnswer(q, text) {
  const flat = (s) => String(s || '').replace(/[\s　，。、；：,.!?！？「」“”"'()（）]/g, '');
  const ans = flat(text);
  const keys = (q.keys || []).map(flat).filter(Boolean);
  const hit = keys.filter((k) => ans.indexOf(k) >= 0);
  const miss = keys.filter((k) => hit.indexOf(k) < 0);
  const ref = flat(q.ref);
  const grams = new Set();
  for (let i = 0; i < ref.length - 1; i++) grams.add(ref.slice(i, i + 2));
  let hitG = 0;
  grams.forEach((g) => { if (ans.indexOf(g) >= 0) hitG++; });
  const keyRate = keys.length ? hit.length / keys.length : 0;
  const coverage = grams.size ? hitG / grams.size : 0;
  const hasNumber = /\d+(\.\d+)?\s*(℃|°|米|m|千米|km|毫米|mm|%|百分比|年|月|日|时)/.test(String(text || ''));
  const evidence = Math.min(1, coverage * 0.8 + (hasNumber ? 0.2 : 0));
  const sufficiency = Math.min(1, ans.length / 60);
  const score = Math.max(0, Math.round(100 * (0.5 * keyRate + 0.35 * evidence + 0.15 * sufficiency)));
  return {
    score, keyRate: Math.round(keyRate * 100), coverage: Math.round(coverage * 100),
    hitKeys: hit.slice(0, 4), missKeys: miss.slice(0, 4), hasNumber,
  };
}
function figureSteps() {
  const prompts = [
    '① 读图例：这张图标了哪些要素？写出你能直接看到的关键信息。',
    '② 找规律：图中的数值或空间分布有什么变化趋势？',
    '③ 得结论：由这些规律可以推出什么地理结论？',
  ];
  return prompts.map((p, i) => ({ step: i + 1, prompt: p }));
}

/* ═══════════════ HTTP 工具 ═══════════════ */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
};
const BODY_LIMIT = 64 * 1024;
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0, over = false, settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      if (over) return resolve({ __tooLarge: true });
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { resolve({ __badJson: true }); }
    };
    req.on('data', (c) => { size += c.length; if (over) return; if (size > BODY_LIMIT) { over = true; chunks.length = 0; return; } chunks.push(c); });
    req.on('end', done); req.on('close', done); req.on('error', done);
  });
}
function send(res, code, body, type) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  res.writeHead(code, { 'Content-Type': type || MIME['.html'], 'Content-Length': buf.length, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' });
  res.end(buf);
}
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': MIME['.json'], 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(body);
}

/* 登录限流：同一 IP 每分钟最多 40 次，防爆破 */
const LOGIN_HITS = new Map();
function loginLimited(ip) {
  const now = Date.now();
  const rec = LOGIN_HITS.get(ip) || { n: 0, until: now + 60000 };
  if (now > rec.until) { rec.n = 0; rec.until = now + 60000; }
  rec.n += 1;
  LOGIN_HITS.set(ip, rec);
  if (LOGIN_HITS.size > 5000) LOGIN_HITS.clear();
  return rec.n > 40;
}

/* ═══════════════ 自动备份（每日一份，保留 30 天） ═══════════════ */
let __lastBackupDay = '';
function autoBackup(reason) {
  if (!STORE.isReady()) return null;
  const day = new Date().toISOString().slice(0, 10);
  if (reason === 'tick' && day === __lastBackupDay) return null;
  const dest = STORE.backup(BACKUP_DIR, 30);
  if (dest) {
    __lastBackupDay = day;
    console.log('[backup] 已备份 ' + path.basename(dest) + '（' + Math.round(fs.statSync(dest).size / 1024) + ' KB）');
  }
  return dest;
}

/* ═══════════════ 路由 ═══════════════ */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  let p = url.pathname;
  try { p = decodeURIComponent(p); } catch (e) { /* 保留原样 */ }
  const ip = (req.socket && req.socket.remoteAddress) || '';

  /* ── 健康检查 ── */
  if (p === '/api/health') {
    const st = STORE.stats();
    const bks = STORE.listBackups(BACKUP_DIR);
    return sendJson(res, 200, {
      ok: true, service: 'geo-xuekao-center', uptime: Math.round(process.uptime()),
      store: st.ready ? 'sqlite' : 'json-fallback',
      storeRows: { review: Object.keys(MEM.review).filter((k) => !k.endsWith('|__streak')).length },
      backupCount: bks.length, lastBackup: bks.length ? bks[0].name : '',
      roster: ROSTER_COUNT, rosterDemo: ROSTER_DEMO,
      demo: DEMO_MODE, demoAccount: DEMO_MODE ? demoAccount() : null,
      points: POINT_BY_K.size, questions: QUESTION_COUNT, figures: FIGURE_BY_SRC.size,
      ts: Date.now(),
    });
  }
  if (p === '/api/ping') {
    return sendJson(res, 200, { ok: true, service: 'geo-xuekao-center', roster: ROSTER_COUNT, points: POINT_BY_K.size, ts: Date.now() });
  }

  /* ── 登录 ── */
  if (req.method === 'POST' && p === '/api/login') {
    if (loginLimited(ip)) return sendJson(res, 429, { ok: false, err: '尝试过于频繁，请 1 分钟后再试' });
    const d = await readBody(req);
    const chk = checkRoster(d.sid, d.name);
    if (!chk.ok) return sendJson(res, 200, { ok: false, err: chk.reason });
    return sendJson(res, 200, { ok: true, sid: chk.sid, name: chk.name, cls: chk.cls, tk: sign(chk.sid) });
  }

  /* ── 考点地图（不含答案） ── */
  if (p === '/api/xuekao/map' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, map: PUBLIC_MAP });
  }

  /* ── 学生状态 ── */
  if (p === '/api/xuekao/state' && req.method === 'GET') {
    const sid = norm(url.searchParams.get('sid')), tk = url.searchParams.get('tk') || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请重新登录' });
    return sendJson(res, 200, { ok: true, points: stateOfStudent(sid), today: dayKey(), streak: streakView(sid) });
  }

  /* ── 闯关判分（服务端判，返回答案与解析 + 复习排程） ── */
  if (p === '/api/kp/check' && req.method === 'POST') {
    const d = await readBody(req);
    const sid = norm(d.sid), tk = d.tk || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请重新登录' });
    const kpIn = String(d.kp || '').trim();
    const item = QUESTION_BY_KEY.get(kpIn + '|' + String(d.qid || ''));
    if (!item) return sendJson(res, 400, { ok: false, err: '题目不存在（考点与题号不匹配）' });
    const ans = (item.q.ans || []).slice().sort((a, b) => a - b);
    const picked = (Array.isArray(d.picked) ? d.picked : [d.picked]).map(Number).filter((x) => !isNaN(x)).sort((a, b) => a - b);
    const correct = picked.length === ans.length && picked.every((v, i) => v === ans[i]);
    const kp = item.k;
    const rec = recordReview(sid, kp, correct);
    return sendJson(res, 200, {
      ok: true, correct, qid: item.q.id, ans: item.q.ans, why: item.q.why || '', kp,
      next: rec.next, streak: rec.streak,
    });
  }

  /* ── 图表专项 ── */
  if (p === '/api/figures' && req.method === 'GET') {
    const type = String(url.searchParams.get('type') || '').trim();
    const conf = String(url.searchParams.get('confidence') || '').trim();
    const items = (FIGURE_INDEX.items || []).filter((f) => f.cap && String(f.cap).trim() && (!type || f.type === type) && (!conf || f.confidence === conf));
    return sendJson(res, 200, { ok: true, labels: FIGURE_INDEX.labels || {}, total: items.length, items: items.slice(0, 200) });
  }
  if (p === '/api/figure/steps' && req.method === 'GET') {
    const f = FIGURE_BY_SRC.get(String(url.searchParams.get('src') || ''));
    if (!f) return sendJson(res, 404, { ok: false, err: '图片不存在' });
    return sendJson(res, 200, { ok: true, figure: f, steps: figureSteps() });
  }
  if (p === '/api/figure/check' && req.method === 'POST') {
    const d = await readBody(req);
    const sid = norm(d.sid), tk = d.tk || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请重新登录' });
    const f = FIGURE_BY_SRC.get(String(d.src || ''));
    if (!f) return sendJson(res, 404, { ok: false, err: '图片不存在' });
    const step = Math.max(1, Math.min(3, Number(d.step) || 1));
    const text = String(d.text || '').trim().slice(0, 600);
    if (text.length < 4) return sendJson(res, 400, { ok: false, err: '请至少写 4 个字' });
    const cap = String(f.cap || f.name);
    /* 评分要点来自图注：按标点切分后取本步对应的 3 个要点；图注太短时用本步通用要点兜底 */
    const real = cap.split(/[（()），,；;、\s]+/).filter((s) => s.length >= 2);
    const fallback = [['图例', '要素', '注记'], ['空间分布', '变化趋势', '极值'], ['成因', '原理', '结论']];
    let own = real.slice((step - 1) * 3, step * 3);
    if (!own.length) own = fallback[step - 1];
    const r = scoreOpenAnswer({ keys: own, ref: cap }, text);
    const tips = [
      '先说清图名、图例、坐标或注记，不要急着下结论。',
      '用「从…到…」「哪里高哪里低」「疏密如何」描述规律。',
      '把规律和地理原理连起来，回答「为什么」和「意味着什么」。',
    ];
    return sendJson(res, 200, Object.assign({
      ok: true, step,
      answer: own.join('；') + (cap ? '（整图图注：' + cap + '）' : ''),
      ref: cap, tip: tips[step - 1],
    }, r));
  }

  /* ── 教师端：班级概览（只读） ── */
  if (p === '/api/teacher/summary' && req.method === 'GET') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const points = [];
    POINT_BY_K.forEach(({ point, chapter }) => {
      let seen = 0, passed = 0;
      ROSTER.forEach((_, sid) => {
        const rec = MEM.review[sid + '|' + point.k];
        if (rec && rec.total > 0) {
          seen += 1;
          const need = LEVEL_NEED[point.level] || 2;
          if (rec.total >= need && (rec.reps || 0) >= need && rec.lastOk) passed += 1;
        }
      });
      points.push({ k: point.k, t: point.t, chapter: chapter.title, level: point.level, levelName: point.levelName, learners: seen, passed });
    });
    const students = [];
    ROSTER.forEach((stu, sid) => {
      const st = stateOfStudent(sid);
      let mastered = 0, learning = 0;
      Object.values(st).forEach((x) => { if (x.status === 'mastered') mastered++; else if (x.status === 'learning') learning++; });
      if (mastered + learning > 0) students.push({ sid, name: stu.name, cls: stu.cls, mastered, learning, total: POINT_BY_K.size });
    });
    students.sort((a, b) => b.mastered - a.mastered);
    return sendJson(res, 200, { ok: true, roster: ROSTER_COUNT, activeLearners: students.length, points, students });
  }

  /* ── 教师端：导出 CSV（可选 ?mask=1 脱敏） ── */
  if (p === '/api/export' && req.method === 'GET') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const mask = url.searchParams.get('mask') === '1';
    const cell = (s) => { s = String(s == null ? '' : s); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const rows = [['学号', '姓名', '班级', '考点', '章节', '状态', '作答次数', '答对次数', '掌握度%', '最近一次']];
    ROSTER.forEach((stu, sid) => {
      const st = stateOfStudent(sid);
      const sidOut = mask ? (sid.length <= 4 ? sid.slice(0, 1) + '***' : sid.slice(0, 2) + '***' + sid.slice(-2)) : sid;
      const nameOut = mask ? (stu.name.slice(0, 1) + (stu.name.length > 1 ? '**' : '')) : stu.name;
      POINT_BY_K.forEach(({ point, chapter }) => {
        const s = st[point.k];
        if (s.seen <= 0) return;
        rows.push([sidOut, nameOut, stu.cls, point.t, chapter.title, s.status === 'mastered' ? '已过' : '练习中', s.seen, s.right, s.mastery, s.lastOk ? '对' : '错']);
      });
    });
    const csv = '\uFEFF' + rows.map((r) => r.map(cell).join(',')).join('\n');
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="xuekao_state.csv"' });
    return res.end(csv);
  }

  /* ── 教师端：备份列表 / 立即备份 / 还原 ── */
  if (p === '/api/backups' && req.method === 'GET') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    return sendJson(res, 200, { ok: true, dir: BACKUP_DIR, list: STORE.listBackups(BACKUP_DIR) });
  }
  if (p === '/api/backup' && req.method === 'POST') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const dest = autoBackup('manual');
    return sendJson(res, 200, { ok: !!dest, name: dest ? path.basename(dest) : '' });
  }
  if (p === '/api/restore' && req.method === 'POST') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const d = await readBody(req);
    const r = STORE.restoreFrom(BACKUP_DIR, d.name, 30);
    if (!r.ok) return sendJson(res, 200, { ok: false, err: r.error || '还原失败' });
    const x = STORE.loadAll('review');
    if (x) MEM.review = x;
    return sendJson(res, 200, { ok: true, restored: d.name });
  }

  /* ── 静态资源 ── */
  if (p === '/favicon.ico' || p === '/favicon.svg') {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#5F7D95"/><text x="32" y="43" font-size="34" text-anchor="middle" fill="#fff" font-family="sans-serif">考</text></svg>';
    return send(res, 200, svg, 'image/svg+xml');
  }
  let rel = p === '/' ? '/index.html' : p;
  const abs = path.join(PUBLIC_DIR, rel);
  if (!abs.startsWith(PUBLIC_DIR) || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
    return send(res, 404, 'not found: ' + rel, MIME['.json']);
  }
  const ext = path.extname(abs).toLowerCase();
  const cache = (ext === '.html') ? 'no-cache' : 'public, max-age=3600';
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff' });
  return fs.createReadStream(abs).pipe(res);
});

/* ═══════════════ 启动与优雅退出 ═══════════════ */
try { autoBackup('start'); } catch (e) { console.warn('[backup] 启动备份失败：' + e.message); }
setInterval(() => { try { autoBackup('tick'); } catch (e) { /* ignore */ } }, 6 * 3600 * 1000).unref();

let __shuttingDown = false;
function gracefulShutdown() {
  if (__shuttingDown) return;
  __shuttingDown = true;
  try { flushStoreSync(); } catch (e) { /* ignore */ }
  process.exit(0);
}
process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);
process.on('exit', () => { try { flushStoreSync(); } catch (e) { /* ignore */ } });

loadRoster();
server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  地球秘境 · 学考中心 已启动');
  console.log('  ────────────────────────────────');
  console.log('  学生入口   http://<域名>:' + PORT + '/');
  console.log('  教师口令   ' + (TEACHER_TOKEN ? '已设置（存于 teacher_token.txt 或环境变量 TEACHER_TOKEN）' : '未设置'));
  console.log('  名单人数   ' + ROSTER_COUNT + ' 人' + (ROSTER_DEMO ? '（示例名单，仅本地体验）' : ''));
  console.log('  考点数量   ' + POINT_BY_K.size + ' 个考点 / ' + QUESTION_COUNT + ' 道题 / ' + FIGURE_BY_SRC.size + ' 张带图注图表');
  console.log('  存储引擎   ' + (STORE.isReady() ? 'SQLite（' + DB_FILE + '）' : 'JSON 文件（降级：' + STORE.error() + '）'));
  console.log('  自动备份   ' + (STORE.isReady() ? BACKUP_DIR + '（每日一份，保留 30 天）' : '未启用'));
  console.log('');
});
