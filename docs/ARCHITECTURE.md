# 架构与数据流

## 一句话

单进程 Node.js HTTP 服务（`server.js`）→ 静态托管 `public/` → 读写 `data/xuekao.db`（`review` 表）；前端是单页 `public/index.html`，只依赖 6 个 `/api/*` 接口。

```
浏览器 public/index.html
   │  ① POST /api/login            → 名单校验 → HMAC 令牌 tk
   │  ② GET  /api/xuekao/map       → 考点地图（无 ans/why）
   │  ③ GET  /api/xuekao/state     → 35 考点状态（由 review 表实时推导）
   │  ④ POST /api/kp/check         → 服务端判分 → 更新 review 表 → 返回 ans/why/next
   │  ⑤ GET  /api/figures|figure/guide → 图表列表 / 原理与重点讲解
   │  ⑥ POST /api/figure/check     → 本步得分 + 参考答案
   ▼
server.js（零依赖）
   ├── 名单   data/private/roster.json（或 GEO_ROSTER）
   ├── 内容   content/xuekao_map.json / content/figure_index.json / public/figs/*
   └── 存储   store_sqlite.js → data/xuekao.db（表 review：key = sid|kp / sid|__streak）
```

## 为什么答案不下发

考点地图 `content/xuekao_map.json` 里每题带 `ans` 与 `why`。服务端启动时构建两份：

- `MAP`：完整版，只在服务端判分时使用；
- `PUBLIC_MAP`：深拷贝后删除每题 `ans`/`why`，`/api/xuekao/map` 只下发这一份。

判分在 `/api/kp/check` 完成，把 `ans`、`why` 随结果返回。学生即使查看页面源码也拿不到答案。

## 题目索引为什么是 `kp|qid`

源题库的题号（如 `l1_1`）在不同考点之间会重复（同一个 `l1_1` 在 5 个考点各有一道不同的题）。
因此服务端用 **`考点 k + 题号 id`** 联合定位题目：`QUESTION_BY_KEY.get(kp + '|' + qid)`；
前端提交时必须带 `kp`，否则返回 400「考点与题号不匹配」。

## 存储模型（`review` 表）

| key | value | 说明 |
|---|---|---|
| `sid|kp` | `{reps, interval, due, right, total, lastTs, lastOk}` | 一个学生对一个考点的复习排程与计数 |
| `sid|__streak` | `{days, best, lastDay, repairs, lastRepair}` | 连续学习天数与修复卡（预留给主项目对齐） |

- 整表读写：`MEM.review` 常驻内存，写操作后 1.2 秒防抖落盘（SQLite 事务整表覆盖）。
- 启动时若 SQLite 表为空且存在 `data/review.json`，自动迁移并把旧文件改名 `.migrated`。
- 没有 `node:sqlite` 的环境（Node < 22）自动降级为 JSON 文件，接口不变。

## 达标与间隔复习

```
need(core/base) = 2, need(known) = 1
mastered ⇔ total ≥ need 且 reps ≥ need 且 lastOk
LADDER = [1, 3, 7, 14, 30]   // 天
nextInterval(reps, ok): ok ? { reps: min(reps+1, 4), interval: LADDER[min(reps,4)] } : { reps: 0, interval: 1 }
```

## 安全边界

| 面 | 措施 |
|---|---|
| 登录 | 学号 + 姓名双因子匹配名单；同 IP 每分钟 40 次限流；错误原因不泄露「学号是否存在」以外的信息 |
| 令牌 | `HMAC-SHA256(名单 + SECRET, 学号)` 取前 24 位；`timingSafeEqual` 比较；不落库、不写日志 |
| 越权 | 学生接口全部校验 `sid + tk` 且只操作本人数据；教师接口校验 `X-Teacher-Token` / `?token=` |
| 静态资源 | `path.join` 后校验前缀，拒绝 `..` 路径穿越；响应带 `X-Content-Type-Options: nosniff` |
| 请求体 | 上限 64 KB，超限丢弃并返回错误，避免内存放大 |
| 备份 | 还原只接受 `geo-YYYYMMDD-HHMMSS.db` 文件名；还原前自动留档可回滚 |
