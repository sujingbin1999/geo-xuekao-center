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
/* 专业版配置：收款码放 public/pay/，价格与微信号可通过环境变量覆盖 */
const PRO_INFO = {
  price: process.env.PRO_PRICE || '99 元 / 永久使用',
  contact: process.env.PRO_CONTACT || '',
  payQr: '/pay/pay_qr.png',
  contactQr: '/pay/contact_qr.png',
};
const ADMIN_KEY = String(process.env.ADMIN_KEY || '').trim();
const PRO_FILE = path.join(DATA_DIR, 'pro_store.json');
function demoAccount() {
  const e = ROSTER.entries().next().value;
  return e ? { sid: String(e[0]), name: e[1] && e[1].name } : null;
}


/* ═══════════════ 数据层：SQLite（自动降级 JSON） ═══════════════ */
const STORE = require('./store_sqlite.js');
const DB_FILE = path.join(DATA_DIR, 'xuekao.db');
const DB_INIT = STORE.init(DB_FILE);
const REVIEW_FILE = path.join(DATA_DIR, 'review.json');
const REAL_EXAM_FILE = path.join(DATA_DIR, 'real_exam.json');

const MEM = { review: {}, real_exam: {} };
const STORE_FILES = { review: REVIEW_FILE, real_exam: REAL_EXAM_FILE };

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
loadStore('real_exam', REAL_EXAM_FILE);

/* 访客（g_ 前缀）的复习与真题测试记录只保留在内存中，落盘/SQLite 时一律过滤，确保刷新即清零且绝不写进数据库 */
function isGuestSid(sid) { return typeof sid === 'string' && sid.indexOf('g_') === 0; }
function isProSid(sid) { return typeof sid === 'string' && sid.indexOf('p_') === 0; }
function persistReview() {
  const out = {};
  for (const k of Object.keys(MEM.review)) {
    const sid = k.split('|')[0];
    if (!isGuestSid(sid)) out[k] = MEM.review[k];
  }
  return out;
}
function persistStore(name) {
  if (name === 'review') return persistReview();
  if (name === 'real_exam') {
    const out = {};
    for (const k of Object.keys(MEM.real_exam)) if (!isGuestSid(k)) out[k] = MEM.real_exam[k];
    return out;
  }
  return MEM[name];
}
const saveTimers = {};
function saveStore(name) {
  const data = persistStore(name);
  if (STORE.isReady()) {
    try { STORE.saveAll(name, data); return; } catch (e) { console.warn('[store] 写入失败：' + e.message); }
  }
  if (saveTimers[name]) return;
  saveTimers[name] = setTimeout(() => {
    saveTimers[name] = null;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = STORE_FILES[name] + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data, null, 1), 'utf8');
      fs.renameSync(tmp, STORE_FILES[name]);
    } catch (e) { console.warn('[store] JSON 写入失败：' + e.message); }
  }, 1200);
  if (saveTimers[name].unref) saveTimers[name].unref();
}
function flushStoreSync() {
  for (const name of Object.keys(STORE_FILES)) {
    if (saveTimers[name]) { clearTimeout(saveTimers[name]); saveTimers[name] = null; }
    const data = persistStore(name);
    if (STORE.isReady()) { try { STORE.saveAll(name, data); } catch (e) { /* ignore */ } }
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(STORE_FILES[name], JSON.stringify(data, null, 1), 'utf8');
    } catch (e) { /* ignore */ }
  }
}

/* ═══════════════ 专业版档案与激活码（独立文件原子落盘） ═══════════════ */
function loadProStore() {
  try { const j = JSON.parse(fs.readFileSync(PRO_FILE, 'utf8')); return { codes: j.codes || {}, users: j.users || {} }; }
  catch (e) { return { codes: {}, users: {} }; }
}
function saveProStore(j) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = PRO_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(j, null, 2), 'utf8');
  fs.renameSync(tmp, PRO_FILE);
}
function proUidForCode(code) { return 'p_' + crypto.createHash('sha256').update('xk-pro:' + code).digest('hex').slice(0, 12); }
function loginWithProCode(rawCode, guestSid, guestTk) {
  const code = String(rawCode || '').trim().toUpperCase();
  const ps = loadProStore();
  const c = ps.codes[code];
  if (!c) return { status: 404, body: { ok: false, err: '激活码无效，请核对后重试' } };
  let sid = c.usedBy || null;
  const firstActivate = !sid || !ps.users[sid];
  const days = c.days === undefined ? 180 : Number(c.days);
  if (firstActivate) {
    sid = proUidForCode(code);
    const planUntil = days > 0 ? Date.now() + days * 86400000 : 0;
    ps.users[sid] = { sid, name: '专业版学员', plan: 'pro', planUntil, createdAt: ps.users[sid] ? ps.users[sid].createdAt : Date.now() };
    c.usedBy = sid; c.usedAt = c.usedAt || Date.now();
    /* 首次开通：把本次访客内存进度迁移到专业档案下，并落盘保存 */
    if (isGuestSid(guestSid) && verifyToken(guestSid, guestTk)) {
      Object.keys(MEM.review).forEach((k) => {
        if (k.indexOf(guestSid + '|') === 0) MEM.review[sid + '|' + k.slice((guestSid + '|').length)] = MEM.review[k];
      });
      saveStore('review');
    }
    saveProStore(ps);
  }
  const u = ps.users[sid];
  if (!u || (u.planUntil && u.planUntil < Date.now())) {
    return { status: 403, body: { ok: false, err: '该专业版已到期，请联系老师续期' } };
  }
  saveProStore(ps);
  return {
    status: 200,
    body: {
      ok: true, sid: u.sid, name: u.name, cls: '专业版', tk: sign(u.sid), pro: true, plan: 'pro', planUntil: u.planUntil,
      firstActivate, needName: !u.name || u.name === '专业版学员',
      message: firstActivate ? (days > 0 ? '已开通专业版（' + days + ' 天），云端进度已开始保存' : '已开通专业版（永久有效），云端进度已开始保存') : '已找回你的专业版进度' + (u.planUntil ? '（有效期至 ' + new Date(u.planUntil).toLocaleDateString('zh-CN') + '）' : '（永久有效）'),
    },
  };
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
/* 「原理与形成过程」讲解库：src → 主题（聚焦地理原理与重点，不含出处/图名/方向元信息） */
const FIGURE_GUIDE = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'content', 'figure_guide.json'), 'utf8')); }
  catch (e) { return { topics: [] }; }
})();
const GUIDE_BY_SRC = new Map();
(FIGURE_GUIDE.topics || []).forEach((t) => {
  (t.srcs || []).forEach((src) => GUIDE_BY_SRC.set(src, t));
});
function guideTopic(src) { return GUIDE_BY_SRC.get(String(src || '')) || null; }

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

/* 图表专项简化：只讲地理原理与形成过程 + 抓重点，不做机械的图注切分与百分比打分 */
function figureGuidePublic(src) {
  const f = FIGURE_BY_SRC.get(String(src || ''));
  const t = guideTopic(src);
  if (!f || !t) return null;
  return { src: f.src, title: t.title, chapter: t.chapter, principle: t.principle, keys: t.keys };
}

/* ═══════════════ 整卷真题与单元测试（2023—2026 浙江学考，逐题解析 · 双选判分） ═══════════════ */
const EXAM_DIR = path.join(ROOT, 'content', 'exam');
const EXAM_SCORE_FILE = path.join(DATA_DIR, 'exam_scores.json');
const EXAM_LIST = [
  { id: 'uzk23', title: '2023年7月浙江学考地理真题', chapter: '浙江学考真题', desc: '20单选＋5双选＋2综合 · 逐题解析 · 满分100' },
  { id: 'uzk24', title: '2024年7月浙江学考地理真题', chapter: '浙江学考真题', desc: '17单选＋7双选＋2综合 · 逐题解析 · 满分100' },
  { id: 'uzk25', title: '2025年7月浙江学考地理真题', chapter: '浙江学考真题', desc: '18单选＋6双选＋2综合 · 逐题解析 · 满分100' },
  { id: 'uzk26', title: '2026年7月浙江学考地理真题', chapter: '浙江学考真题', desc: '18单选＋6双选＋2综合 · 逐题解析 · 满分100' },
];
const EXAM_PASS = 60;
const EXAM_TEXT_MAX = 4000;
const EXAM_CACHE = {};
function examPaper(id) {
  const pid = String(id || '');
  if (!/^u[a-z0-9]{1,8}$/.test(pid)) return null;
  if (EXAM_CACHE[pid] != null) return EXAM_CACHE[pid];
  const f = path.join(EXAM_DIR, pid + '.json');
  let j = null;
  try { if (fs.existsSync(f)) j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { j = null; }
  EXAM_CACHE[pid] = j;
  return j;
}
const EXAM_SYN_GROUPS = [
  ['比热容', '比热', '热容量'], ['太阳高度角', '太阳高度'], ['大气逆辐射', '逆辐射'],
  ['二氧化碳', 'CO2', 'CO₂'], ['太阳辐射', '太阳能'], ['昼夜温差', '气温日较差', '日较差'],
  ['大气削弱作用', '削弱作用'], ['保温作用', '保温效应'],
];
function examSynVariants(w) {
  const w0 = String(w || '');
  if (!w0) return [];
  const set = new Set([w0]);
  EXAM_SYN_GROUPS.forEach((g) => g.forEach((m) => {
    if (w0.indexOf(m) < 0) return;
    g.forEach((x) => { if (x !== m) set.add(w0.split(m).join(x)); });
  }));
  return Array.from(set);
}
const EXAM_NEG_RE = /不是|并非|并不|没有|没能|不会|不能|难以|无法|无关|相反|错误|不对|否认/;
const EXAM_CLAUSE_SEP = /[，。；！？,.;!?\n\r]/;
function examKeywordHit(t, w) {
  const w0 = String(w || '');
  if (!w0) return false;
  const tl = String(t || '').toLowerCase();
  const selfNeg = /^[无沒没不非]/.test(w0);
  const variants = examSynVariants(w0);
  for (let vi = 0; vi < variants.length; vi++) {
    const vl = String(variants[vi]).toLowerCase();
    if (!vl) continue;
    let from = 0;
    while (from <= tl.length) {
      const idx = tl.indexOf(vl, from);
      if (idx < 0) break;
      if (!selfNeg) {
        const pre = tl.slice(Math.max(0, idx - 6), idx);
        let cut = 0;
        for (let i = pre.length - 1; i >= 0; i--) { if (EXAM_CLAUSE_SEP.test(pre[i])) { cut = i + 1; break; } }
        if (EXAM_NEG_RE.test(pre.slice(cut))) { from = idx + 1; continue; }
      }
      return true;
    }
  }
  return false;
}
function examPointHit(pt, text) {
  const t = String(text || '');
  if (!t || !pt) return false;
  const hitAny = (list) => (list || []).some((w) => examKeywordHit(t, w));
  const okAny = hitAny(pt.any);
  const mustOk = !pt.must || !pt.must.length || hitAny(pt.must);
  let allOk = true;
  if (Array.isArray(pt.all) && pt.all.length) {
    allOk = pt.all.every((g) => {
      if (Array.isArray(g)) return g.some((w) => examKeywordHit(t, w));
      if (typeof g === 'string') return examKeywordHit(t, g);
      if (g && typeof g === 'object') {
        const a = !g.any || !g.any.length || hitAny(g.any);
        const m = !g.must || !g.must.length || hitAny(g.must);
        return a && m;
      }
      return false;
    });
  }
  return okAny && mustOk && allOk;
}
function examGradeBig(paper, answers) {
  const parts = (paper.big && paper.big.parts) || [];
  const detail = [];
  let got = 0, full = 0;
  parts.forEach((part, i) => {
    const txt = String((answers && answers[i]) || '').slice(0, EXAM_TEXT_MAX);
    const hits = [], miss = [], points = [];
    let pGot = 0;
    (part.points || []).forEach((pt) => {
      const ptLabel = pt.label || (pt.any || []).slice(0, 2).join('／');
      const hit = examPointHit(pt, txt);
      points.push({ w: pt.w, label: ptLabel, hit, by: 'rule' });
      if (hit) { pGot += pt.w; hits.push(ptLabel); } else miss.push(ptLabel);
    });
    got += pGot; full += part.score;
    detail.push({ p: part.p, score: pGot, full: part.score, hits, miss, empty: !txt.trim(), points, gradedBy: 'rule' });
  });
  return { score: got, full, detail };
}
function examGrade(paper, payload) {
  const cp = Math.max(1, Number(paper.choicePoint) || 4);
  const answers = (payload && payload.choice) || [];
  let cGot = 0, cFull = 0;
  const wrong = [];
  paper.choice.forEach((q, i) => {
    const pt = Math.max(1, Number(q.point) || cp);
    cFull += pt;
    const picked = answers[i];
    if (q.type === 'multi' && Array.isArray(q.a)) {
      /* 学考双选：全对得满分，只选对 1 项且无错选得（满分-1）分，错选或多选不得分 */
      const ans = q.a.map(Number).sort((a, b) => a - b);
      const pick = (Array.isArray(picked) ? picked : picked == null || picked === '' ? [] : [picked])
        .map(Number).filter((x) => Number.isInteger(x)).sort((a, b) => a - b);
      const hit = pick.filter((x) => ans.includes(x));
      const bad = pick.some((x) => !ans.includes(x));
      if (!bad && hit.length === ans.length) cGot += pt;
      else if (!bad && hit.length === 1 && pt >= 3) cGot += pt - 1;
      else wrong.push(i);
    } else {
      const ans = Number(q.a);
      if (Number.isInteger(Number(picked)) && Number(picked) === ans) cGot += pt;
      else wrong.push(i);
    }
  });
  const big = examGradeBig(paper, payload && payload.big);
  return { choiceScore: cGot, choiceFull: cFull, bigScore: big.score, bigFull: big.full,
    score: cGot + big.score, full: cFull + big.full, wrongIdx: wrong, bigDetail: big.detail, choicePoint: cp };
}
function examPaperPublic(paper, withAnswer) {
  const wa = !!withAnswer;
  return {
    id: paper.id, title: paper.title, chapter: paper.chapter, scope: paper.scope,
    minutes: paper.minutes, source: paper.source, choicePoint: paper.choicePoint,
    full: paper.choice.reduce((s, q) => s + (Number(q.point) || paper.choicePoint || 4), 0) +
      ((paper.big && paper.big.parts) || []).reduce((s, x) => s + (x.score || 0), 0),
    pass: EXAM_PASS,
    choice: paper.choice.map((q, i) => Object.assign(
      { no: i + 1, q: q.q, o: q.o, type: q.type || 'single', point: Number(q.point) || paper.choicePoint || 4, fig: q.fig },
      wa ? { a: q.a, ex: q.ex } : {})),
    big: {
      q: paper.big.q, material: paper.big.material, fig: paper.big.fig,
      parts: paper.big.parts.map((p, i) => {
        const base = { no: i, p: p.p, score: p.score, fig: p.fig };
        if (wa) base.ref = p.ref;
        return base;
      }),
    },
  };
}
function loadExamScores() {
  try { return JSON.parse(fs.readFileSync(EXAM_SCORE_FILE, 'utf8')) || {}; } catch (e) { return {}; }
}
function saveExamScores(obj) {
  try {
    const tmp = EXAM_SCORE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    fs.renameSync(tmp, EXAM_SCORE_FILE);
  } catch (e) { console.warn('[exam] 成绩落盘失败：' + e.message); }
}
function examRankOf(sid, paperId, cls) {
  const all = loadExamScores();
  const rows = Object.values(all).filter((r) => r && r.paper === paperId && (!cls || r.cls === cls));
  const mine = rows.filter((r) => norm(r.sid) === norm(sid)).sort((a, b) => (b.score || 0) - (a.score || 0))[0];
  if (!mine) return null;
  const better = rows.filter((r) => (r.score || 0) > (mine.score || 0)).length;
  return { rank: better + 1, clsTotal: rows.length, rankAll: Object.values(all).filter((r) => r && r.paper === paperId).length };
}
function examIdentity(d) {
  const sid = norm(d && d.sid);
  const tk = String((d && d.tk) || '');
  if (!sid || !verifyToken(sid, tk)) return null;
  const chk = checkRoster(sid, (d && (d.student || d.name)) || '');
  if (chk.ok) return { sid: chk.sid, name: chk.name, cls: chk.cls || '' };
  if (sid.indexOf('p_') === 0 || sid.indexOf('g_') === 0)
    return { sid, name: String((d && (d.student || d.name)) || '专业版学员').slice(0, 30), cls: '专业版' };
  return null;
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
/* 激活码接口防爆破：同一来源每分钟失败超过 20 次暂时拒绝（成功不计数，避免误伤正常开通） */
const PRO_FAIL = new Map();
function proLoginBlocked(ip) {
  const r = PRO_FAIL.get(ip);
  return !!(r && r.until > Date.now() && r.n >= 20);
}
function proLoginFail(ip) {
  const now = Date.now();
  let r = PRO_FAIL.get(ip);
  if (!r || r.until < now) r = { n: 0, until: now + 60000 };
  r.n += 1;
  PRO_FAIL.set(ip, r);
  if (PRO_FAIL.size > 5000) PRO_FAIL.clear();
}
/* 管理密钥常量时间比对，避免计时侧信道 */
function adminKeyOk(req) {
  const got = Buffer.from(String(req.headers['x-admin-key'] || ''), 'utf8');
  const want = Buffer.from(ADMIN_KEY, 'utf8');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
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

/* ═══════════════ 真题测试题库与判分（综合题已全部填空化） ═══════════════ */
const REAL_BANK = (() => {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(ROOT, 'content/real_exam_bank.json'), 'utf8'));
    return j && j.years ? j : { years: {} };
  } catch (e) { console.warn('[real] 题库加载失败：' + e.message); return { years: {} }; }
})();
const REAL_YEARS = Object.keys(REAL_BANK.years).sort().reverse();
function publicRealExam(year) {
  const src = REAL_BANK.years[String(year)];
  if (!src) return null;
  return {
    year: String(year), title: src.title, total: src.total, duration: src.duration,
    note: src.note || '', sections: src.sections,
    questions: src.questions.map((q) => ({
      id: q.id, no: q.no, type: q.type, score: q.score, stem: q.stem,
      material: q.material || '', options: q.options || [], optImgs: q.optImgs || [], figs: q.figs || [],
      blanks: q.blanks ? q.blanks.map((b) => ({
        id: b.label, label: b.label, before: b.before || '', after: b.after || '', score: b.score,
      })) : undefined,
    })),
  };
}
function normAns(s) {
  return String(s == null ? '' : s)
    .replace(/[\s　,，.。、；;：:!！?？"'()（）\[\]【】「」『』《》<>—\-_~～]/g, '')
    .toLowerCase()
    .replace(/ⅰ/g, 'i').replace(/ⅱ/g, 'ii').replace(/ⅲ/g, 'iii')
    .replace(/Ⅰ/g, 'i').replace(/Ⅱ/g, 'ii').replace(/Ⅲ/g, 'iii');
}
function blankRight(text, accepts) {
  const a = normAns(text);
  if (!a) return false;
  for (const raw of accepts || []) {
    const b = normAns(raw);
    if (!b) continue;
    if (a === b) return true;
    if (a.length >= 2 && b.indexOf(a) >= 0) return true;
    if (b.length >= 2 && a.indexOf(b) >= 0) return true;
  }
  return false;
}
function gradeRealExam(year, answers) {
  const src = REAL_BANK.years[String(year)];
  if (!src) return null;
  const inp = answers && typeof answers === 'object' ? answers : {};
  let score = 0, max = 0;
  const byType = {
    single: { name: '单项选择题', earned: 0, max: 0, right: 0, count: 0 },
    double: { name: '双项选择题', earned: 0, max: 0, right: 0, count: 0 },
    blank: { name: '综合题（填空化）', earned: 0, max: 0, right: 0, count: 0 },
  };
  const details = [], kpLoss = {}, masterSet = [];
  for (const q of src.questions) {
    max += q.score;
    const bt = byType[q.type];
    bt.max += q.score; bt.count += 1;
    let earned = 0, correct = false, userAns = null, blankDetails = null;
    if (q.type === 'single') {
      const raw = inp[q.id];
      const picked = Number(raw);
      userAns = (raw === undefined || raw === null || raw === '' || isNaN(picked)) ? -1 : picked;
      correct = userAns === q.ans[0];
      earned = correct ? q.score : 0;
    } else if (q.type === 'double') {
      const arr = Array.isArray(inp[q.id]) ? inp[q.id] : [];
      const picked = [...new Set(arr.map(Number))].filter((x) => Number.isInteger(x) && x >= 0 && x < q.options.length).sort((a, b) => a - b);
      userAns = picked;
      const ans = q.ans.slice().sort((a, b) => a - b);
      const hit = picked.filter((x) => ans.indexOf(x) >= 0);
      if (picked.length === 2 && hit.length === 2) { earned = q.score; correct = true; }
      else if (picked.length === 1 && hit.length === 1) { earned = Math.min(2, q.score); }
    } else {
      const vals = inp[q.id] || {};
      blankDetails = q.blanks.map((b) => {
        const txt = String(vals[b.label] || vals[b.id] || '').trim().slice(0, 200);
        const ok = blankRight(txt, b.accept);
        if (ok) earned += b.score;
        return { id: b.label, label: b.label, user: txt, right: ok, score: b.score,
          earned: ok ? b.score : 0, accept: (b.accept || []).slice(0, 3),
          why: b.why || '', kp: b.kp || '', master: b.master || '' };
      });
      correct = earned === q.score;
    }
    score += earned;
    bt.earned += earned;
    if (correct) bt.right += 1;
    const kp = q.kp || '综合';
    if (!kpLoss[kp]) kpLoss[kp] = { kp, earned: 0, max: 0, master: q.master || '' };
    kpLoss[kp].earned += earned; kpLoss[kp].max += q.score;
    if (earned < q.score && q.master) masterSet.push(q.master);
    details.push({ id: q.id, no: q.no, type: q.type, score: q.score, earned, correct,
      ans: q.ans, why: q.why || '', kp, master: q.master || '', userAns, blanks: blankDetails });
  }
  const weakPoints = Object.values(kpLoss).filter((x) => x.earned < x.max)
    .sort((a, b) => (b.max - b.earned) - (a.max - a.earned)).slice(0, 10)
    .map((x) => ({ kp: x.kp, earned: x.earned, max: x.max,
      pct: Math.round(x.earned / x.max * 100), master: x.master }));
  const mustMaster = [], seenM = new Set();
  for (const w of weakPoints) {
    if (w.master && !seenM.has(w.master)) { seenM.add(w.master); mustMaster.push(w.master); }
  }
  for (const d of details) {
    if (!d.blanks) continue;
    for (const b of d.blanks) {
      if (!b.right && b.master && !seenM.has(b.master)) { seenM.add(b.master); mustMaster.push(b.master); }
    }
  }
  for (const m of masterSet) {
    if (!seenM.has(m)) { seenM.add(m); mustMaster.push(m); }
    if (mustMaster.length >= 10) break;
  }
  return { year: String(year), title: src.title, score, total: max,
    pct: Math.round(score / max * 100), byType, details, weakPoints,
    mustMaster: mustMaster.slice(0, 10) };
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
      realYears: REAL_YEARS.length, realQuestions: REAL_YEARS.reduce((n, y) => n + REAL_BANK.years[y].questions.length, 0),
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

  /* ── 访客体验与专业版（免登录专区） ── */
  if (req.method === 'GET' && p === '/api/pro/info') {
    return sendJson(res, 200, { ok: true, demo: DEMO_MODE, price: PRO_INFO.price, contact: PRO_INFO.contact, payQr: PRO_INFO.payQr, contactQr: PRO_INFO.contactQr });
  }
  if (req.method === 'POST' && p === '/api/auth/guest') {
    if (!DEMO_MODE) return sendJson(res, 403, { ok: false, err: '访客体验仅在在线演示模式下开放' });
    const sid = 'g_' + crypto.randomBytes(8).toString('hex');
    return sendJson(res, 200, { ok: true, sid, name: '体验访客', cls: '在线体验', tk: sign(sid), guest: true });
  }
  if (req.method === 'POST' && p === '/api/pro/login') {
    if (proLoginBlocked(ip)) return sendJson(res, 429, { ok: false, err: '激活码尝试过于频繁，请 1 分钟后再试' });
    const d = await readBody(req);
    const r = loginWithProCode(d.code, norm(d.guestSid), String(d.guestTk || ''));
    if (r.status !== 200) proLoginFail(ip);
    return sendJson(res, r.status, r.body);
  }
  if (req.method === 'POST' && p === '/api/pro/profile') {
    const d = await readBody(req);
    const sid = norm(d.sid);
    if (!isProSid(sid) || !verifyToken(sid, d.tk)) return sendJson(res, 401, { ok: false, err: '请先用激活码登录专业版' });
    const ps = loadProStore();
    const u = ps.users[sid];
    if (!u) return sendJson(res, 404, { ok: false, err: '专业版档案不存在' });
    if (u.planUntil && u.planUntil < Date.now()) return sendJson(res, 403, { ok: false, err: '专业版已到期，请联系老师续期' });
    const nm = String(d.name || '').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 16);
    if (!nm) return sendJson(res, 400, { ok: false, err: '请输入昵称（1~16 个字）' });
    u.name = nm;
    saveProStore(ps);
    return sendJson(res, 200, { ok: true, sid, name: nm });
  }
  if (req.method === 'POST' && p === '/api/admin/pro') {
    if (!ADMIN_KEY || !adminKeyOk(req)) {
      return sendJson(res, 403, { ok: false, err: '未配置管理密钥或密钥不正确（服务端需设置环境变量 ADMIN_KEY）' });
    }
    const d = await readBody(req);
    if (d.action === 'generate') {
      const rawDays = Number(d.days);
      const days = Number.isFinite(rawDays) ? Math.min(3650, Math.max(0, Math.floor(rawDays))) : 180;
      const count = Math.min(200, Math.max(1, Number(d.count) || 5));
      const ps = loadProStore();
      const made = [];
      for (let i = 0; i < count; i++) {
        const raw = crypto.randomBytes(6).toString('hex').toUpperCase();
        const code = 'XK-' + raw.slice(0, 4) + '-' + raw.slice(4, 8) + '-' + raw.slice(8, 12);
        ps.codes[code] = { days, createdAt: Date.now(), usedBy: null, usedAt: null };
        made.push(code);
      }
      saveProStore(ps);
      return sendJson(res, 200, { ok: true, made, days, total: Object.keys(ps.codes).length });
    }
    if (d.action === 'list') {
      const ps = loadProStore();
      const list = Object.entries(ps.codes).map(([code, c]) => {
        const u = ps.users[c.usedBy];
        return { code, days: c.days, activated: !!c.usedBy, usedAt: c.usedAt || 0, planUntil: u ? u.planUntil || 0 : 0 };
      });
      return sendJson(res, 200, { ok: true, total: list.length, list });
    }
    if (d.action === 'delete') {
      const code = String(d.code || '').trim().toUpperCase();
      if (!code) return sendJson(res, 400, { ok: false, err: '缺少激活码' });
      const ps = loadProStore();
      if (!ps.codes[code]) return sendJson(res, 404, { ok: false, err: '激活码不存在' });
      const usedBy = ps.codes[code].usedBy;
      delete ps.codes[code];
      if (usedBy) delete ps.users[usedBy];
      saveProStore(ps);
      return sendJson(res, 200, { ok: true, code, total: Object.keys(ps.codes).length });
    }
    if (d.action === 'export') {
      const ps = loadProStore();
      const review = {};
      Object.keys(MEM.review).forEach((k) => { if (k.indexOf('p_') === 0) review[k] = MEM.review[k]; });
      return sendJson(res, 200, { ok: true, exportedAt: Date.now(), codes: ps.codes, users: ps.users, review });
    }
    if (d.action === 'import') {
      if (!d.data || !d.data.codes || !d.data.users) return sendJson(res, 400, { ok: false, err: '备份格式不正确' });
      saveProStore({ codes: d.data.codes, users: d.data.users });
      if (d.data.review && typeof d.data.review === 'object') {
        Object.keys(MEM.review).forEach((k) => { if (k.indexOf('p_') === 0) delete MEM.review[k]; });
        Object.assign(MEM.review, d.data.review);
        saveStore('review');
      }
      return sendJson(res, 200, { ok: true, message: '专业版备份已恢复' });
    }
    return sendJson(res, 400, { ok: false, err: '不支持的 action' });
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

  /* ── 图表专项：按主题讲原理 · 抓重点（简练版） ── */
  if (p === '/api/figures' && req.method === 'GET') {
    const type = String(url.searchParams.get('type') || '').trim();
    const conf = String(url.searchParams.get('confidence') || '').trim();
    const items = (FIGURE_INDEX.items || []).filter((f) => f.cap && String(f.cap).trim() && (!type || f.type === type) && (!conf || f.confidence === conf));
    /* 下发简练主题信息（原理与重点），绝不把图注出处/方向当要点 */
    const list = items.map((f) => {
      const t = guideTopic(f.src);
      return {
        src: f.src, type: f.type, label: f.label, confidence: f.confidence,
        title: t ? t.title : '', chapter: t ? t.chapter : '', principle: t ? t.principle : '', keys: t ? t.keys : [],
      };
    });
    return sendJson(res, 200, { ok: true, labels: FIGURE_INDEX.labels || {}, topics: FIGURE_GUIDE.topics || [], total: list.length, items: list.slice(0, 200) });
  }
  if ((p === '/api/figure/guide' || p === '/api/figure/steps') && req.method === 'GET') {
    const g = figureGuidePublic(url.searchParams.get('src'));
    if (!g) return sendJson(res, 404, { ok: false, err: '图片不存在' });
    return sendJson(res, 200, { ok: true, figure: g });
  }
  if (p === '/api/figure/check' && req.method === 'POST') {
    const d = await readBody(req);
    const sid = norm(d.sid), tk = d.tk || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请重新登录' });
    const g = figureGuidePublic(d.src);
    if (!g) return sendJson(res, 404, { ok: false, err: '图片不存在' });
    const text = String(d.text || '').trim().slice(0, 600);
    if (text.length < 4) return sendJson(res, 400, { ok: false, err: '请至少写 4 个字' });
    /* 只比对真正的地理重点（keys），不出现出处、图名、方向等元信息；
       允许「河流下切」这类常见简写命中「下切侵蚀」（连续子串≥2字且达关键词一半） */
    const flat = (s) => String(s || '').replace(/[\s　，。、；：,.!?！？「」“”"'()（）]/g, '').toLowerCase();
    const ans = flat(text);
    const keyHit = (k) => {
      const t = flat(k);
      if (!t) return false;
      if (ans.indexOf(t) >= 0) return true;
      const minLen = Math.max(2, Math.ceil(t.length / 2));
      for (let i = 0; i < t.length; i++) {
        for (let len = t.length - 1; len >= minLen; len--) {
          if (i + len <= t.length && ans.indexOf(t.slice(i, i + len)) >= 0) return true;
        }
      }
      return false;
    };
    const hitKeys = g.keys.filter(keyHit);
    const missKeys = g.keys.filter((k) => hitKeys.indexOf(k) < 0);
    return sendJson(res, 200, {
      ok: true, title: g.title, principle: g.principle, keys: g.keys,
      hitKeys, missKeys, mastered: missKeys.length === 0,
    });
  }

  /* ── 真题测试：年份清单与试卷（不下发答案） ── */
  if (p === '/api/real/exam' && req.method === 'GET') {
    const year = String(url.searchParams.get('year') || '').trim();
    const list = REAL_YEARS.map((y) => ({
      year: y, title: REAL_BANK.years[y].title, total: REAL_BANK.years[y].total,
      duration: REAL_BANK.years[y].duration, questionCount: REAL_BANK.years[y].questions.length,
      blankCount: REAL_BANK.years[y].questions.reduce((n, q) => n + (q.blanks ? q.blanks.length : 0), 0),
      figCount: REAL_BANK.years[y].questions.reduce((n, q) => n + (q.figs ? q.figs.length : 0), 0),
    }));
    if (!year) return sendJson(res, 200, { ok: true, years: list, exam: null });
    const exam = publicRealExam(year);
    if (!exam) return sendJson(res, 404, { ok: false, err: '该年份真题不存在' });
    const sid = norm(url.searchParams.get('sid')), tk = url.searchParams.get('tk') || '';
    const best = (sid && verifyToken(sid, tk) && MEM.real_exam[sid]) ? MEM.real_exam[sid] : null;
    return sendJson(res, 200, { ok: true, years: list, exam, best });
  }

  /* ── 真题测试：提交判分（服务端判，返回分数/逐题明细/薄弱考点/要掌握的内容） ── */
  if (p === '/api/real/submit' && req.method === 'POST') {
    const d = await readBody(req);
    const sid = norm(d.sid), tk = String(d.tk || '');
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请重新进入' });
    const year = String(d.year || '').trim();
    const result = gradeRealExam(year, d.answers);
    if (!result) return sendJson(res, 404, { ok: false, err: '该年份真题不存在' });
    const rec = {
      ts: Date.now(), year: result.year, score: result.score, total: result.total,
      pct: result.pct, byType: result.byType,
      weakPoints: result.weakPoints, mustMaster: result.mustMaster,
    };
    if (!MEM.real_exam[sid]) MEM.real_exam[sid] = {};
    const prev = MEM.real_exam[sid][result.year];
    MEM.real_exam[sid][result.year] = {
      attempts: (prev ? prev.attempts : 0) + 1,
      best: Math.max(prev ? prev.best : 0, result.score),
      last: rec,
    };
    const saved = !isGuestSid(sid);
    if (saved) saveStore('real_exam');
    return sendJson(res, 200, { ok: true, result, saved, record: MEM.real_exam[sid][result.year] });
  }

  /* ── 真题测试：个人历史成绩（访客仅内存） ── */
  if (p === '/api/real/records' && req.method === 'GET') {
    const sid = norm(url.searchParams.get('sid')), tk = url.searchParams.get('tk') || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效' });
    return sendJson(res, 200, { ok: true, records: MEM.real_exam[sid] || {}, guest: isGuestSid(sid) });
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
      if (mastered + learning > 0 || MEM.real_exam[sid]) students.push({ sid, name: stu.name, cls: stu.cls, mastered, learning, total: POINT_BY_K.size, realExam: MEM.real_exam[sid] || null });
    });
    students.sort((a, b) => b.mastered - a.mastered);
    /* 专业版学员（激活码用户）的学习过程记录：按 p_ 前缀从复习表聚合 */
    const proStudents = Object.values(loadProStore().users || {}).map((u) => {
      let mastered = 0, learning = 0, attempts = 0, right = 0, lastTs = 0;
      const sk = u.sid + '|__streak';
      const streakRec = MEM.review[sk] || null;
      Object.keys(MEM.review).forEach((k) => {
        if (k.indexOf(u.sid + '|') !== 0 || k === sk) return;
        const rec = MEM.review[k];
        if (!rec || !rec.total) return;
        attempts += rec.total || 0;
        right += rec.right || 0;
        if ((rec.lastTs || 0) > lastTs) lastTs = rec.lastTs;
        const kp = k.slice((u.sid + '|').length);
        const point = POINT_BY_K.get(kp);
        const need = point ? (LEVEL_NEED[point.point.level] || 2) : 2;
        if (rec.total >= need && (rec.reps || 0) >= need && rec.lastOk) mastered += 1; else learning += 1;
      });
      return {
        sid: u.sid, name: u.name || '专业版学员', createdAt: u.createdAt || 0, planUntil: u.planUntil || 0,
        mastered, learning, attempts, right, accuracy: attempts ? Math.round((right / attempts) * 100) : null,
        streak: streakRec ? (streakRec.days || 0) : 0, lastActive: lastTs || u.createdAt || 0,
        realExam: MEM.real_exam[u.sid] || null,
      };
    }).sort((a, b) => (b.lastActive || 0) - (a.lastActive || 0));
    return sendJson(res, 200, { ok: true, roster: ROSTER_COUNT, activeLearners: students.length, points, students, proStudents });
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

  /* ── 整卷真题与单元测试（2023—2026 浙江学考 · 逐题解析） ── */
  if (p === '/api/exam/list') {
    const who = examIdentity({ sid: url.searchParams.get('sid'), tk: url.searchParams.get('tk'),
      name: url.searchParams.get('name') || url.searchParams.get('student') });
    const all = loadExamScores();
    return sendJson(res, 200, {
      ok: true, pass: EXAM_PASS,
      list: EXAM_LIST.map((e) => {
        const paper = examPaper(e.id);
        const mine = who ? Object.values(all)
          .filter((r) => r && norm(r.sid) === who.sid && r.paper === e.id)
          .sort((a, b) => (b.score || 0) - (a.score || 0))[0] : null;
        const rank = mine ? examRankOf(who.sid, e.id, mine.cls || who.cls) : null;
        const full = paper
          ? paper.choice.reduce((s, q) => s + (Number(q.point) || paper.choicePoint || 4), 0) +
            ((paper.big && paper.big.parts) || []).reduce((s, x) => s + (x.score || 0), 0)
          : 0;
        return Object.assign({}, e, {
          url: '/exam.html?paper=' + encodeURIComponent(e.id), full,
          choiceCount: paper ? paper.choice.length : 0,
          multiCount: paper ? paper.choice.filter((q) => q.type === 'multi').length : 0,
          minutes: paper ? paper.minutes : 45,
          score: mine ? mine.score : null, passed: mine ? (mine.score >= EXAM_PASS) : null,
          rank: rank ? rank.rank : null, clsTotal: rank ? rank.clsTotal : null,
        });
      }),
    });
  }
  if (req.method === 'GET' && p === '/api/exam/paper') {
    const paper = examPaper(url.searchParams.get('paper'));
    if (!paper) return sendJson(res, 200, { ok: false, err: '没有这套试卷' });
    return sendJson(res, 200, { ok: true, paper: examPaperPublic(paper, false) });
  }
  if (req.method === 'POST' && p === '/api/exam/submit') {
    const d = await readBody(req);
    if (d && typeof d === 'object') {
      if (!Array.isArray(d.big)) d.big = [];
      if (!Array.isArray(d.choice)) d.choice = [];
    }
    const who = examIdentity(d);
    if (!who) return sendJson(res, 200, { ok: false, err: '登录已失效或名单不匹配，请重新登录' });
    const paper = examPaper(d.paper);
    if (!paper) return sendJson(res, 200, { ok: false, err: '没有这套试卷' });
    const g = examGrade(paper, d);
    const key = who.sid + '|' + paper.id;
    const all = loadExamScores();
    const prev = all[key];
    const better = !prev || g.score >= (prev.score || 0);
    all[key] = {
      sid: who.sid, name: who.name, cls: who.cls, paper: paper.id,
      score: better ? g.score : prev.score,
      bestScore: Math.max(prev ? (prev.bestScore || prev.score || 0) : 0, g.score),
      thisScore: g.score, choiceScore: g.choiceScore, bigScore: g.bigScore,
      full: g.full, passed: Math.max(prev ? (prev.bestScore || prev.score || 0) : 0, g.score) >= EXAM_PASS,
      tries: (prev ? prev.tries || 0 : 0) + 1, ts: Date.now(),
    };
    saveExamScores(all);
    const rank = examRankOf(who.sid, paper.id, who.cls);
    const full = examPaperPublic(paper, true);
    return sendJson(res, 200, {
      ok: true,
      paper: { id: paper.id, title: paper.title, choicePoint: g.choicePoint, full: g.full, pass: EXAM_PASS },
      result: {
        score: all[key].score, thisScore: g.score, bestScore: all[key].bestScore,
        choiceScore: g.choiceScore, choiceFull: g.choiceFull,
        bigScore: g.bigScore, bigFull: g.bigFull, full: g.full, passed: all[key].passed,
        improved: better, tries: all[key].tries, rank: rank ? rank.rank : 0,
        rankAll: rank ? rank.rankAll : 0, clsTotal: rank ? rank.clsTotal : 0, cls: who.cls,
      },
      answer: { choice: full.choice, big: full.big },
      grade: { wrongIdx: g.wrongIdx, bigDetail: g.bigDetail },
    });
  }

  /* ── 静态资源 ── */
  if (p === '/favicon.ico' || p === '/favicon.svg') {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#5F7D95"/><text x="32" y="43" font-size="34" text-anchor="middle" fill="#fff" font-family="sans-serif">考</text></svg>';
    return send(res, 200, svg, 'image/svg+xml');
  }
  let rel = p === '/' ? '/index.html' : p;
  if (rel === '/pro' || rel === '/pro_admin' || rel === '/pro_admin/') rel = '/pro_admin.html';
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
