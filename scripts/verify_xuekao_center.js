#!/usr/bin/env node
/**
 * verify_xuekao_center.js —— 地球秘境学考中心 自动化验收
 *
 * 用法：node scripts/verify_xuekao_center.js
 * 规则：独立端口 + 临时数据目录（GEO_DATA_DIR）+ 临时名单（GEO_ROSTER），不触碰正式 data/。
 */
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
let passed = 0, failed = 0;
function T(name, cond, detail) {
  console.log((cond ? '  ✅ ' : '  ❌ ') + '[' + (cond ? 'PASS' : 'FAIL') + '] ' + name + (detail ? '  —— ' + detail : ''));
  if (cond) passed++; else failed++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function req(port, method, p, body, headers) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    const h = Object.assign({}, headers || {});
    if (data) { h['Content-Type'] = 'application/json; charset=utf-8'; h['Content-Length'] = data.length; }
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch (e) { /* ignore */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}
function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
async function waitUp(port, child) {
  for (let i = 0; i < 100; i++) {
    if (child.exitCode != null) break;
    try { const r = await req(port, 'GET', '/api/ping'); if (r.status === 200 && r.json && r.json.ok) return r.json; } catch (e) { /* retry */ }
    await sleep(150);
  }
  throw new Error('服务未能启动：\n' + (child._log || '').slice(-2500));
}

(async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'geo-xuekao-'));
  const dataDir = path.join(tmpRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const rosterFile = path.join(tmpRoot, 'roster.json');
  fs.writeFileSync(rosterFile, JSON.stringify({ classes: { '测试班': [['90001', '张三'], ['90002', '李四']] } }), 'utf8');
  const TEACHER = 'xk-teacher-token';
  const port = await getFreePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      PORT: String(port), GEO_DATA_DIR: dataDir, GEO_ROSTER: rosterFile,
      TEACHER_TOKEN: TEACHER, SECRET: 'xuekao-verify-secret',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child._log = '';
  child.stdout.on('data', (b) => { child._log += b; });
  child.stderr.on('data', (b) => { child._log += b; });

  let exitCode = 0;
  try {
    console.log('\n▶ 1. 健康检查与静态资源');
    const h = await waitUp(port, child);
    const health = await req(port, 'GET', '/api/health');
    const hj = health.json || {};
    T('1a /api/health 正常：35 考点 / 120 题 / 94 图 / 2 人名单', hj.ok === true && hj.points === 35 && hj.questions === 120 && hj.figures === 94 && hj.roster === 2, JSON.stringify({ points: hj.points, questions: hj.questions, figures: hj.figures, roster: hj.roster, store: hj.store }));
    const page = await req(port, 'GET', '/');
    T('1b 首页 HTTP 200，含登录表单与页面标题', page.status === 200 && page.text.indexOf('学考自主过关') >= 0 && page.text.indexOf('学号') >= 0 && page.text.indexOf('inName') >= 0);
    const css = await req(port, 'GET', '/design-system.css');
    T('1c 静态样式可访问', css.status === 200 && css.text.length > 1000);
    const trav = await req(port, 'GET', '/..%2f..%2fserver.js');
    T('1d 路径穿越被拒（404）', trav.status === 404);

    console.log('\n▶ 2. 登录与鉴权');
    const badName = await req(port, 'POST', '/api/login', { sid: '90001', name: '错名' });
    T('2a 姓名不一致 → ok:false 中文原因', badName.json && badName.json.ok === false && /不一致/.test(badName.json.err || ''), badName.json && badName.json.err);
    const badSid = await req(port, 'POST', '/api/login', { sid: '99999', name: '查无此人' });
    T('2b 学号不在名单 → ok:false', badSid.json && badSid.json.ok === false && /名单/.test(badSid.json.err || ''));
    const lg = await req(port, 'POST', '/api/login', { sid: '90001', name: '张三' });
    const sid = '90001', tk = lg.json && lg.json.tk;
    T('2c 正确学号+姓名登录 → 24 位 tk + 班级', lg.json && lg.json.ok === true && tk && tk.length === 24 && lg.json.cls === '测试班');
    const noTk = await req(port, 'GET', '/api/xuekao/state?sid=90001&tk=bad');
    T('2d 无效令牌查状态 → 401', noTk.status === 401 && noTk.json.ok === false);

    console.log('\n▶ 3. 考点地图（答案不下发）');
    const mp = await req(port, 'GET', '/api/xuekao/map');
    const map = mp.json && mp.json.map;
    const pts = (map.chapters || []).reduce((a, c) => a.concat(c.points), []);
    const qs = pts.reduce((a, p) => a.concat(p.questions || []), []);
    T('3a0 已删除气压带风带/季风/天气系统/整体性与差异性考点', !pts.some(function(p){return ['r3k6','r3k7','r3k8','r5k6','r5k7'].indexOf(p.k)>=0}));
    T('3a 地图 5 章 35 考点 120 题', map.chapters.length === 5 && pts.length === 35 && qs.length === 120, `chapters=${map.chapters.length} points=${pts.length} questions=${qs.length}`);
    T('3b 下发的地图不含答案字段 ans / why', qs.every((q) => q.ans === undefined && q.why === undefined && q.stem && Array.isArray(q.opts)));
    T('3c 带图题仍保留 img 字段（24 道）', qs.filter((q) => q.img).length === 24, 'withImg=' + qs.filter((q) => q.img).length);

    console.log('\n▶ 4. 闯关判分 + 达标规则 + 间隔复习');
    const st0 = await req(port, 'GET', `/api/xuekao/state?sid=${sid}&tk=${tk}`);
    T('4a 初始状态：35 个考点全部未过', st0.json && st0.json.ok === true && Object.keys(st0.json.points).length === 35 && Object.values(st0.json.points).every((x) => x.status === 'new'));

    const known = pts.find((p) => p.level === 'known' && (p.questions || []).length);
    const core = pts.find((p) => p.level === 'core' && (p.questions || []).length);
    const kq = known.questions[0];
    const wrong = await req(port, 'POST', '/api/kp/check', { sid, tk, lesson: known.r, qid: kq.id, kp: known.k, picked: [0, 1, 2, 3, 4] });
    T('4b 答错 → correct:false，返回正确答案与解析', wrong.json && wrong.json.ok === true && wrong.json.correct === false && Array.isArray(wrong.json.ans) && wrong.json.why, `ans=${JSON.stringify(wrong.json && wrong.json.ans)}`);
    const rightAns = wrong.json.ans;
    const right1 = await req(port, 'POST', '/api/kp/check', { sid, tk, lesson: known.r, qid: kq.id, kp: known.k, picked: rightAns });
    T('4c 答对 → correct:true，复习间隔 1 天、reps=1', right1.json && right1.json.correct === true && right1.json.next && right1.json.next.interval === 1 && right1.json.next.reps === 1, JSON.stringify(right1.json && right1.json.next));
    const st1 = await req(port, 'GET', `/api/xuekao/state?sid=${sid}&tk=${tk}`);
    T('4d 「一般了解」考点答对 1 次即点亮「已过」', st1.json.points[known.k].status === 'mastered' && st1.json.points[known.k].mastery === 50, JSON.stringify({ status: st1.json.points[known.k].status, mastery: st1.json.points[known.k].mastery }));

    const cq = core.questions[0];
    const cWrong = await req(port, 'POST', '/api/kp/check', { sid, tk, lesson: core.r, qid: cq.id, kp: core.k, picked: [0, 1, 2, 3, 4] });
    const cAns = cWrong.json.ans;
    const c1 = await req(port, 'POST', '/api/kp/check', { sid, tk, lesson: core.r, qid: cq.id, kp: core.k, picked: cAns });
    const stA = await req(port, 'GET', `/api/xuekao/state?sid=${sid}&tk=${tk}`);
    T('4e 「必考核心」答对 1 次仍为练习中（需连续 2 次）', c1.json.correct === true && stA.json.points[core.k].status === 'learning' && stA.json.points[core.k].need === 2, stA.json.points[core.k].status);
    const c2 = await req(port, 'POST', '/api/kp/check', { sid, tk, lesson: core.r, qid: cq.id, kp: core.k, picked: cAns });
    const stB = await req(port, 'GET', `/api/xuekao/state?sid=${sid}&tk=${tk}`);
    T('4f 连续答对 2 次 → 点亮「已过」，间隔升到 3 天', c2.json.next.reps === 2 && c2.json.next.interval === 3 && stB.json.points[core.k].status === 'mastered', JSON.stringify({ reps: c2.json.next.reps, interval: c2.json.next.interval, status: stB.json.points[core.k].status }));
    const c3 = await req(port, 'POST', '/api/kp/check', { sid, tk, lesson: core.r, qid: cq.id, kp: core.k, picked: [0, 1, 2, 3, 4] });
    T('4g 答错后连续计数归零（间隔回到 1 天、reps=0）', c3.json.next.reps === 0 && c3.json.next.interval === 1 && c3.json.correct === false);

    console.log('\n▶ 5. 图表专项 · 看原理 · 抓重点（简练版）');
    const figs = await req(port, 'GET', '/api/figures?confidence=high');
    T('5a /api/figures 返回 94 张图表且均带原理与重点', figs.json && figs.json.ok === true && figs.json.total === 94
      && figs.json.items.length === 94 && figs.json.items.every((f) => f.title && f.principle && f.keys && f.keys.length >= 2));
    const metaBad = /湘教版|必修一|W—E|W-E|教材|自绘|航拍|照片|图\s*[12]/;
    T('5a2 下发的原理与重点不含出处/图名/方向等元信息', figs.json && figs.json.items.every((f) =>
      !metaBad.test(f.title) && !metaBad.test(f.principle) && f.keys.every((k) => !metaBad.test(k))));
    const f0 = figs.json.items.find((f) => f.title.indexOf('阶地') >= 0) || figs.json.items[0];
    const guide = await req(port, 'GET', '/api/figure/guide?src=' + encodeURIComponent(f0.src));
    T('5b 图表讲解返回原理与形成过程 + 2~3 个重点', guide.json && guide.json.ok === true
      && guide.json.figure.title === f0.title && guide.json.figure.principle && guide.json.figure.keys.length >= 2
      && !metaBad.test(guide.json.figure.principle));
    const imgOk = await req(port, 'GET', f0.src);
    T('5c 图表图片文件可访问（200）', imgOk.status === 200 && imgOk.text.length > 100);
    const chk = await req(port, 'POST', '/api/figure/check', { sid, tk, src: f0.src, text: f0.keys.join('，') });
    T('5d 按重点作答 → 全部命中（mastered=true），只比对地理重点不出现出处', chk.json && chk.json.ok === true
      && chk.json.mastered === true && chk.json.hitKeys.length === f0.keys.length && chk.json.missKeys.length === 0
      && !JSON.stringify(chk.json).match(/湘教版|必修一|W—E/));
    const chkShort = await req(port, 'POST', '/api/figure/check', { sid, tk, src: f0.src, text: '嗯' });
    T('5e 少于 4 字被拒（400）', chkShort.status === 400 && chkShort.json.ok === false);

    console.log('\n▶ 6. 教师端只读接口');
    const noAuth = await req(port, 'GET', '/api/teacher/summary');
    T('6a 无口令访问教师概览 → 403', noAuth.status === 403);
    const sum = await req(port, 'GET', '/api/teacher/summary?token=' + TEACHER);
    T('6b 教师概览：2 人名单、1 名活跃学生、35 个考点统计', sum.json && sum.json.ok === true && sum.json.roster === 2 && sum.json.activeLearners === 1 && sum.json.points.length === 35, JSON.stringify({ roster: sum.json && sum.json.roster, active: sum.json && sum.json.activeLearners }));
    const csv = await req(port, 'GET', '/api/export?token=' + TEACHER + '&mask=1');
    T('6c 导出 CSV（脱敏）含表头且不含完整学号', csv.status === 200 && csv.text.indexOf('学号,姓名,班级') >= 0 && csv.text.indexOf('90***01') >= 0 && csv.text.indexOf('90001') < 0);
    const bks = await req(port, 'GET', '/api/backups?token=' + TEACHER);
    T('6d 备份列表可读（启动时已自动备份一份）', bks.json && bks.json.ok === true && bks.json.list.length >= 1, 'count=' + (bks.json && bks.json.list && bks.json.list.length));
  } catch (e) {
    console.error('\n⛔ 验收异常：' + (e && e.stack || e));
    failed++;
  } finally {
    try { child.kill('SIGTERM'); } catch (e) { /* ignore */ }
    await sleep(300);
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }

  console.log('\n════════════════════════════════════════');
  console.log(`学考中心验收：PASS ${passed} 项，FAIL ${failed} 项`);
  console.log('════════════════════════════════════════');
  if (failed > 0) exitCode = 1;
  process.exit(exitCode);
})();
