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
  const env = { ...process.env, PORT: String(port), GEO_DATA_DIR: tmp, DATA_DIR: tmp, DEMO_MODE: '1', ADMIN_KEY: ADMIN, TEACHER_TOKEN: 'test-teacher-token' };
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
    T('1f2 激活码为 48 位熵格式 XK-XXXX-XXXX-XXXX', /^XK-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/.test(code), code);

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
    T('2c1 首次激活返回 needName=true（引导设置昵称）', act.needName === true);
    const badProf = await req(port, 'POST', '/api/pro/profile', { sid: act.sid, tk: 'bad-token', name: '小明' });
    T('2c2 昵称接口拒绝错误凭证（401）', badProf.status === 401);
    const prof = await req(port, 'POST', '/api/pro/profile', { sid: act.sid, tk: act.tk, name: '高一3班 小王' });
    T('2c3 专业版设置自定义昵称成功', prof.json.ok === true && prof.json.name === '高一3班 小王');
    const rec2 = (await req(port, 'POST', '/api/pro/login', { code })).json;
    T('2c4 二次找回返回自定义昵称且 needName=false', rec2.name === '高一3班 小王' && rec2.needName === false, rec2.name);
    const sumNo = await req(port, 'GET', '/api/teacher/summary');
    T('2c5 教师学习记录接口未带口令被拒（403）', sumNo.status === 403);
    const sum = await req(port, 'GET', '/api/teacher/summary?token=test-teacher-token');
    const psRec = (sum.json.proStudents || []).find((x) => x.sid === act.sid);
    T('2c6 教师概览含专业版学员学习过程记录（昵称/作答/掌握）',
      sum.json.ok === true && !!psRec && psRec.name === '高一3班 小王' && (psRec.attempts >= 1 || psRec.mastered + psRec.learning >= 1),
      psRec ? JSON.stringify(psRec) : 'missing');
    const info = (await req(port, 'GET', '/api/pro/info')).json;
    T('2d 公开专业版信息接口正常', info.ok && !!info.price && !!info.payQr);
    const trR = await fetch('http://127.0.0.1:' + port + '/teacher.html');
    const trHtml = await trR.text();
    T('2d1 教师后台页面 /teacher.html 可访问（含永久激活码生成与学习记录面板）', trR.status === 200 && /教师后台/.test(trHtml) && /tPro/.test(trHtml) && /teacher\/summary/.test(trHtml) && /adGen/.test(trHtml) && /codeGenCard/.test(trHtml));
    const genP = await req(port, 'POST', '/api/admin/pro', { action: 'generate', days: 0, count: 1, _h: { 'x-admin-key': ADMIN } });
    const codeP = genP.json.made[0];
    const actP = (await req(port, 'POST', '/api/pro/login', { code: codeP })).json;
    T('2d2 永久激活码（days=0）激活后 planUntil=0 且提示永久有效', genP.json.days === 0 && actP.ok && actP.planUntil === 0 && /永久/.test(actP.message || ''));
    const recP = (await req(port, 'POST', '/api/pro/login', { code: codeP })).json;
    T('2d3 永久激活码再次登录仍有效且同档案', recP.ok && recP.planUntil === 0 && recP.firstActivate === false && recP.sid === actP.sid);
    T('2d4 默认价格文案为 99 元 / 永久使用', /99 元/.test(info.price || '') && /永久/.test(info.price || ''), info.price);
    /* ── 真题测试栏目验收 ── */
    const years = (await req(port, 'GET', '/api/real/exam')).json;
    const totalQ = (years.years || []).reduce((n, y) => n + y.questionCount, 0);
    T('3a 近年真题列表含 2022—2025 共 4 套、105 题', years.ok === true && years.years.length === 4 && totalQ === 105, '题数=' + totalQ);
    const ex22 = (await req(port, 'GET', '/api/real/exam?year=2022')).json.exam;
    T('3b 试卷接口不下发答案与填空得分点', ex22 && ex22.questions.length === 26 && !JSON.stringify(ex22).includes('"ans"') && !JSON.stringify(ex22).includes('"accept"'));
    const bank = JSON.parse(fs.readFileSync(path.join(ROOT, 'content/real_exam_bank.json'), 'utf8')).years;
    let figOk = true, figMissing = 0;
    for (const y of Object.keys(bank)) {
      for (const q of bank[y].questions) {
        for (const f of q.figs) {
          if (!fs.existsSync(path.join(ROOT, 'public', f.src))) { figOk = false; figMissing++; }
        }
      }
    }
    T('3c 105 题全部配图文件存在且路径准确', figOk, '缺失=' + figMissing);
    let optOk = true, optBad = [], optImgMissing = 0;
    for (const y of Object.keys(bank)) {
      const ex = y === '2022' ? ex22 : (await req(port, 'GET', '/api/real/exam?year=' + y)).json.exam;
      for (const q of ex.questions) {
        if (q.type === 'blank') continue;
        if (!q.options || q.options.length !== 4 || q.options.some((o) => !o || String(o).trim().length < 1
            || (!q.optImgs || !q.optImgs.length) && ['A', 'B', 'C', 'D'].indexOf(String(o).trim()) >= 0)) {
          optOk = false; optBad.push(q.id + ':' + JSON.stringify(q.options));
        }
        for (const f of (q.optImgs || [])) {
          if (!fs.existsSync(path.join(ROOT, 'public', f))) { optOk = false; optImgMissing++; }
        }
      }
    }
    T('3c2 97 道选择题均有具体选项内容，图形选项图完整', optOk, '异常=' + JSON.stringify(optBad) + ' 缺图=' + optImgMissing);
    function perfectAnswers(year) {
      const ans = {};
      for (const q of bank[year].questions) {
        if (q.type === 'single') ans[q.id] = q.ans[0];
        else if (q.type === 'double') ans[q.id] = q.ans;
        else { ans[q.id] = {}; for (const b of q.blanks) ans[q.id][b.label] = b.accept[0]; }
      }
      return ans;
    }
    let allPerfect = true;
    for (const y of ['2022', '2023', '2024', '2025']) {
      const r = (await req(port, 'POST', '/api/real/submit', { sid: g2.sid, tk: g2.tk, year: y, answers: perfectAnswers(y) })).json;
      if (!r.ok || r.result.score !== r.result.total) allPerfect = false;
    }
    T('3d 四年真题按官方答案提交均得满分', allPerfect);
    const part = (await req(port, 'POST', '/api/real/submit', {
      sid: g2.sid, tk: g2.tk, year: '2022',
      answers: { '2022-1': 0, '2022-21': [1], '2022-27': { '27(1)-1': '京津冀' } },
    })).json;
    T('3e 单选/双选单对得2分/填空关键词判分准确', part.result.score === 6,
      '得分=' + part.result.score + ' 明细=' + part.result.details.filter((d) => d.earned > 0).map((d) => d.id + ':' + d.earned).join(','));
    T('3f 提交返回分数、题型数据、薄弱考点与要掌握的内容',
      part.result.byType.single.earned === 2 && part.result.byType.double.earned === 2 && part.result.byType.blank.earned === 2 &&
      part.result.weakPoints.length > 0 && part.result.mustMaster.length > 0);
    T('3g 访客真题成绩仅内存保存（saved=false）', part.saved === false);
    const dbRealKeys = (() => {
      try {
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(path.join(tmp, 'xuekao.db'), { readOnly: true });
        const rows = db.prepare("SELECT k FROM kv WHERE store='real_exam'").all();
        db.close(); return rows.map((r) => r.k);
      } catch (e) { return []; }
    })();
    T('3h 访客真题成绩绝不写入 SQLite', !dbRealKeys.some((k) => k.startsWith('g_')), '库内键数=' + dbRealKeys.length);
    const proSub = (await req(port, 'POST', '/api/real/submit', { sid: act.sid, tk: act.tk, year: '2025', answers: perfectAnswers('2025') })).json;
    T('3i 专业版真题成绩保存到云端（saved=true）', proSub.saved === true && proSub.result.score === 100);
    srv.kill(); await sleep(400); srv = spawnSrv(); await waitReady();
    const recsAfter = (await req(port, 'GET', `/api/real/records?sid=${act.sid}&tk=${act.tk}`)).json;
    const guestRecsAfter = (await req(port, 'GET', `/api/real/records?sid=${g2.sid}&tk=${g2.tk}`)).json;
    T('3j 重启后专业版真题成绩保留、访客成绩清零',
      recsAfter.records['2025'] && recsAfter.records['2025'].best === 100 && Object.keys(guestRecsAfter.records).length === 0);
    const sum2 = (await req(port, 'GET', '/api/teacher/summary?token=test-teacher-token')).json;
    const ps2 = (sum2.proStudents || []).find((x) => x.sid === act.sid);
    T('3k 教师概览含专业版学员真题成绩', !!(ps2 && ps2.realExam && ps2.realExam['2025']));
    const idxHtml = await (await fetch('http://127.0.0.1:' + port + '/')).text();
    T('3l 首页含真题测试入口与填空化说明', /openReal/.test(idxHtml) && /真题测试/.test(idxHtml) && /填空化/.test(idxHtml));

    /* 激活码接口防爆破：连续输错 20 次后触发限流 */
    let limited = false;
    for (let i = 0; i < 25; i++) {
      const r = await req(port, 'POST', '/api/pro/login', { code: 'XK-0000-0000-0000' });
      if (r.status === 429) { limited = true; break; }
    }
    T('2e 连续输错激活码触发限流（429）', limited);
  } finally {
    srv.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('\n════════════════════════════════════════');
  console.log(`学考中心专业版验收：PASS ${pass} 项，FAIL ${fail} 项`);
  console.log('════════════════════════════════════════');
  if (fail) process.exit(1);
})();
