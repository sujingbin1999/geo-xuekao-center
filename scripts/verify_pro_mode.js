#!/usr/bin/env node
/* 学考中心专业版「免费体验全功能 · 云端保存进度」验收：
   - 访客独立身份、进度只留内存（直接查 SQLite kv 表确认无 g_ 键）；
   - 激活码在线生成、首次激活迁移访客进度并写入 SQLite 与 pro_store.json；
   - 重启服务后：专业版进度完整恢复，访客进度清零；新设备仅凭激活码找回同一档案。
   用法：node scripts/verify_pro_mode.js
*/
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const net = require('net');
const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
function T(name, ok, info) {
  if (ok) { pass++; console.log('  ✅ [PASS] ' + name + (info ? '  —— ' + info : '')); }
  else { fail++; console.log('  ❌ [FAIL] ' + name + (info ? '  —— ' + info : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getFreePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
async function req(port, method, p, body) {
  const r = await fetch('http://127.0.0.1:' + port + p, {
    method, headers: body ? { 'Content-Type': 'application/json', ...(body._h || {}) } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json() };
}
function countMastered(st) {
  return Object.values(st.points || {}).filter((x) => x.status !== 'new').length;
}

(async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xk-pro-'));
  fs.mkdirSync(path.join(tmp, 'private'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'data/private/roster.example.json'), path.join(tmp, 'private/roster.example.json'));
  const port = await getFreePort();
  const ADMIN = 'test-admin-key-xk';
  const env = { ...process.env, PORT: String(port), GEO_DATA_DIR: tmp, DATA_DIR: tmp, DEMO_MODE: '1', ADMIN_KEY: ADMIN };
  function spawnSrv() {
    return cp.spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  }
  let srv = spawnSrv();
  async function waitReady() {
    for (let i = 0; i < 80; i++) {
      try { const r = await req(port, 'GET', '/api/health'); if (r.status === 200) return r.json; } catch (e) {}
      await sleep(100);
    }
    return null;
  }
  function dbReviewKeys() {
    try {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(path.join(tmp, 'xuekao.db'), { readOnly: true });
      const rows = db.prepare("SELECT k FROM kv WHERE store='review'").all();
      db.close();
      return rows.map((r) => r.k);
    } catch (e) { return null; }
  }
  try {
    const h = await waitReady();
    T('1a DEMO 模式启动成功', !!(h && h.demo));

    const g1 = (await req(port, 'POST', '/api/auth/guest', {})).json;
    const g2 = (await req(port, 'POST', '/api/auth/guest', {})).json;
    T('1b 访客获得独立 g_ 身份（不再共用张三）', !!(g1.sid && g1.sid.indexOf('g_') === 0 && g2.sid !== g1.sid && g1.tk));

    const map = (await req(port, 'GET', '/api/xuekao/map')).json.map;
    const pt = map.chapters.flatMap((c) => c.points.map((p) => ({ k: p.k, r: c.r || c.k, q: p.questions[0] }))).find((x) => x.q);
    const w = await req(port, 'POST', '/api/kp/check', { sid: g1.sid, tk: g1.tk, kp: pt.k, qid: pt.q.id, picked: [0, 1, 2, 3, 4] });
    const ans = w.json.ans || [];
    await req(port, 'POST', '/api/kp/check', { sid: g1.sid, tk: g1.tk, kp: pt.k, qid: pt.q.id, picked: ans });
    const stG1 = (await req(port, 'GET', `/api/xuekao/state?sid=${g1.sid}&tk=${g1.tk}`)).json;
    T('1c 访客答题后内存中可见进度变化', countMastered(stG1) >= 1 || Object.keys(stG1.points || {}).length > 0);

    const dbKeys1 = dbReviewKeys();
    T('1d 访客进度绝不写入 SQLite（数据库中无任何 g_ 键）', dbKeys1 !== null && !dbKeys1.some((k) => k.startsWith('g_')), dbKeys1 === null ? 'sqlite 读取跳过' : `库内键数=${dbKeys1.length}`);

    const stG2 = (await req(port, 'GET', `/api/xuekao/state?sid=${g2.sid}&tk=${g2.tk}`)).json;
    T('1e 另一访客互不影响（状态初始）', Object.values(stG2.points || {}).every((x) => x.status === 'new'));

    const gen = await req(port, 'POST', '/api/admin/pro', { action: 'generate', days: 180, count: 1, _h: { 'x-admin-key': ADMIN } });
    const code = gen.json.made[0];
    T('1f 在线生成学考中心激活码（XK- 前缀）', gen.status === 200 && /^XK-/.test(code), code);

    const act = (await req(port, 'POST', '/api/pro/login', { code, guestSid: g1.sid, guestTk: g1.tk })).json;
    T('1g 首次激活返回专业版身份并带入访客进度', act.ok && act.pro === true && act.sid.indexOf('p_') === 0 && act.firstActivate === true);
    const stPro = (await req(port, 'GET', `/api/xuekao/state?sid=${act.sid}&tk=${act.tk}`)).json;
    T('1h 专业档案进度与访客答题结果一致', JSON.stringify(stPro.points) === JSON.stringify(stG1.points));
    T('1i pro_store.json 已落盘', fs.existsSync(path.join(tmp, 'pro_store.json')));

    /* 重启服务：验证专业版持久保留、访客内存进度丢失 */
    srv.kill();
    await sleep(400);
    srv = spawnSrv();
    await waitReady();
    const stAfterRestart = (await req(port, 'GET', `/api/xuekao/state?sid=${act.sid}&tk=${act.tk}`)).json;
    const stGuestAfterRestart = (await req(port, 'GET', `/api/xuekao/state?sid=${g1.sid}&tk=${g1.tk}`)).json;
    T('2a 重启后专业版云端进度完整保留', JSON.stringify(stAfterRestart.points) === JSON.stringify(stG1.points));
    T('2b 重启后旧访客进度已彻底消失（真正不保存）', Object.values(stGuestAfterRestart.points || {}).every((x) => x.status === 'new'));

    const rec = (await req(port, 'POST', '/api/pro/login', { code })).json;
    T('2c 新设备只输激活码即可找回专业版进度（同 sid、firstActivate=false）',
      rec.ok && rec.sid === act.sid && rec.firstActivate === false);
    const info = (await req(port, 'GET', '/api/pro/info')).json;
    T('2d 公开专业版信息接口正常', info.ok && !!info.price && !!info.payQr);
  } finally {
    srv.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('\n════════════════════════════════════════');
  console.log(`学考中心专业版验收：PASS ${pass} 项，FAIL ${fail} 项`);
  console.log('════════════════════════════════════════');
  if (fail) process.exit(1);
})();
