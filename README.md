# 地球秘境 · 学考中心

> 高一地理 · 湘教版必修第一册 · 浙江学业水平合格考「考点自主过关」独立应用
> **35 个考点 · 120 道题 · 5 章 · 94 张带图注图表（39 个原理主题）· 2022—2025 浙江学考真题 105 题 · 间隔复习 · 图表专项·看原理·抓重点 · 教师只读看板**

[![Node](https://img.shields.io/badge/node-%E2%89%A520-3c873a)](https://nodejs.org/)
[![deps](https://img.shields.io/badge/dependencies-0-brightgreen)](#)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![tests](https://img.shields.io/badge/tests-67%20passed-success)](#测试)

一个**零第三方依赖**的 Node.js 小应用：学生用学号 + 姓名登录 → 按考点地图逐点闯关 → 同一考点连续答对即点亮「已过」→ 按 1/3/7/14/30 天间隔自动安排回炉；另配「图表专项 · 看原理 · 抓重点」原理讲解与教师只读概览 / 导出。

> 本项目原为「地球秘境 · 公网课堂」里的学考模块，现拆分为独立仓库，可单独部署、单独使用。

## 在线体验

> **无需安装，点开即玩**：[打开在线演示](https://wbapp-itdltwqlgnini9pu4rs8qw.app.workbuddy.cc/?sharecode=NPZD2FTPOM)
>
> **免登录，点开即用**：在线演示以独立访客身份进入，**不含任何真实学生信息**。全部 35 个考点闯关、图表专项与 4 年真题免费开放；**访客进度不保存**（只留在当次内存中，刷新或关闭页面即清零，绝不写入数据库）。需要跨天积累过关进度时，在右上角「专业版」凭激活码开通云端存档。
>
> 自己部署时默认仍是「学号 + 姓名」名单制登录；仅在线演示以 `DEMO_MODE=1 node server.js` 启动才开启免登录。

---

## 目录

- [功能](#功能)
- [快速开始](#快速开始)
- [环境变量](#环境变量)
- [目录结构](#目录结构)
- [接口一览](#接口一览)
- [达标规则与间隔复习](#达标规则与间隔复习)
- [图表专项：看原理 · 抓重点](#图表专项看原理--抓重点)
- [数据与隐私](#数据与隐私)
- [测试](#测试)
- [部署](#部署)
- [相关项目](#相关项目)
- [许可](#许可)

---

## 功能

| 模块 | 说明 |
|---|---|
| 学号 + 姓名登录 | 名单制（`data/private/roster.json`），HMAC 令牌，登录限流 40 次/分/IP |
| 考点地图 | 5 章 35 考点，三级分级：必考核心（约 70%）/ 常考基础（约 20%）/ 一般了解（约 10%） |
| 六步闭环 | 学考点 → 闯关测 → 看灯 → 自助归因 → 回炉判定；答错时给出错因选项与针对性提示 |
| 达标即止 | 同一考点**连续答对** need 次（必考核心/常考基础 2 次，一般了解 1 次）即点亮「已过」 |
| 间隔复习 | 答对后下次复习间隔 1 → 3 → 7 → 14 → 30 天；答错归零、1 天后回炉 |
| 图表专项 | 94 张真实图表归为 39 个原理主题；每图直接讲「原理与形成过程」+ 2~3 个重点，自测只比对地理重点，不把出处/图名/方向当要点 |
| 答案不下发 | `/api/xuekao/map` 只下发题干与选项；`ans` / `why` 仅在服务端判分后随结果返回 |
| 教师只读端 | `/api/teacher/summary`（班级概览）、`/api/export?mask=1`（脱敏 CSV）、备份列表 / 立即备份 / 一键还原 |
| 存储 | Node 22 内置 `node:sqlite`（WAL + 事务）；无 SQLite 环境自动降级 JSON 文件 |
| 自动备份 | 启动时 + 每 6 小时检查，每日一份，保留 30 天 |

## 快速开始

要求：**Node.js ≥ 20（推荐 22）**，零依赖，无需 `npm install`。

```bash
git clone <你的仓库地址> geo-xuekao-center
cd geo-xuekao-center

# 1) 准备名单（仓库里只有示例名单，可直接先体验）
cp data/private/roster.example.json data/private/roster.json
#    按格式填入真实学生：{"classes":{"高一(1)班":[["学号","姓名"], ...]}}

# 2) 启动（默认 3200 端口）
node server.js
# 学生入口   http://localhost:3200/
# 教师口令   未设 TEACHER_TOKEN 时自动生成并写入 teacher_token.txt
```

浏览器打开 <http://localhost:3200/>，用示例账号 `20260101 / 张三` 登录即可体验完整流程。

> 生产部署请务必设置 `SECRET` 与 `TEACHER_TOKEN` 环境变量，见 [环境变量](#环境变量) 与 [docs/DEPLOY.md](docs/DEPLOY.md)。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `3200` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `GEO_DATA_DIR` | `./data` | 数据目录（`xuekao.db`、`backups/`、`private/`） |
| `GEO_ROSTER` | `data/private/roster.json` | 外部名单文件路径（云主机可把名单放到源码目录之外） |
| `SECRET` | `xuekao-center-2026` | 令牌签名附加密钥，**生产必须修改** |
| `TEACHER_TOKEN` | 自动生成写入 `teacher_token.txt` | 教师接口口令 |

完整示例见 [.env.example](.env.example)。

## 目录结构

```
地球秘境学考中心/
├── server.js                  # 服务端（零依赖，单文件 ~600 行）
├── store_sqlite.js            # SQLite 存储层（kv 表 + 事务 + 备份/还原）
├── package.json
├── public/
│   ├── index.html             # 单页应用：登录 / 考点地图 / 六步闭环 / 图表专项
│   ├── design-system.css      # 设计系统（token / 组件 / 无障碍）
│   ├── theme-v2.css           # 明亮主题
│   └── figs/                  # 177 张配图（94 张图注图表 + 真题等题图），15.1 MB
├── content/
│   ├── xuekao_map.json        # 考点地图：5 章 / 35 考点 / 120 题（含答案，仅服务端使用）
│   ├── figure_index.json      # 图表索引：94 张图表（类型 / 图注 / 置信度）
│   └── figure_guide.json      # 原理讲解库：39 个主题的原理与形成过程 + 重点（不含出处元信息）
├── data/private/
│   └── roster.example.json    # 示例名单（真实 roster.json 不入库）
├── scripts/
│   └── verify_xuekao_center.js# 自动化验收（29 项）
├── docs/
│   ├── ARCHITECTURE.md        # 架构与数据流
│   ├── DEPLOY.md              # 部署（systemd / Docker / Nginx / HTTPS）
│   └── DATA.md                # 数据字典与内容格式
└── .github/workflows/ci.yml   # CI：语法检查 + 验收测试
```

## 接口一览

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/health` | — | 健康检查：考点 / 题目 / 图表 / 名单数、存储引擎、备份数 |
| GET | `/api/ping` | — | 存活探针 |
| POST | `/api/login` | — | `{sid,name}` → `{ok,sid,name,cls,tk}` |
| GET | `/api/xuekao/map` | — | 考点地图（**已剥离 ans/why**） |
| GET | `/api/xuekao/state?sid&tk` | 学生令牌 | 35 个考点状态 + 今日日期 + 连胜 |
| POST | `/api/kp/check` | 学生令牌 | `{sid,tk,kp,qid,picked}` → 服务端判分，返回 `correct/ans/why/next` |
| GET | `/api/figures?confidence=high&type=` | — | 带图注图表列表（94 张） |
| GET | `/api/figure/guide?src=` | — | 该图所属主题的原理与形成过程 + 重点 |
| POST | `/api/figure/check` | 学生令牌 | `{sid,tk,src,text}` → 是否抓到地理重点（hitKeys / missKeys / mastered） |
| GET | `/api/teacher/summary?token=` | 教师口令 | 班级概览：35 考点逐点学习人数 / 过关人数、学生列表 |
| GET | `/api/export?token=&mask=1` | 教师口令 | 导出 CSV（`mask=1` 脱敏学号与姓名） |
| GET | `/api/backups?token=` | 教师口令 | 备份列表 |
| POST | `/api/backup` | 教师口令 | 立即备份一份 |
| POST | `/api/restore` | 教师口令 | `{name}` 还原指定备份（还原前自动留档） |

## 达标规则与间隔复习

```
need = 必考核心(core) / 常考基础(base) → 2 ；一般了解(known) → 1
已过(mastered) ⇔ 总作答 ≥ need 且 连续答对(reps) ≥ need 且 最近一次答对
间隔阶梯 = [1, 3, 7, 14, 30] 天；答对 reps+1、取阶梯下一档；答错 reps=0、间隔回到 1 天
```

- 「连续答对」用 `reps` 计数：答对递增、答错归零，因此「连续」不会被历史高分掩盖。
- 学生状态（`/api/xuekao/state`）由 `review` 表实时推导，不另存冗余状态，避免两处不一致。

## 图表专项：看原理 · 抓重点

94 张真实图表按知识点归为 **39 个原理主题**（`content/figure_guide.json`，可由 `scripts/build_figure_guide.js` 全量校验重建）。每张图直接给出：

- **原理与形成过程**：2~3 句讲清「为什么、怎么形成」，如「河流阶地：地壳间歇性抬升使河流重新下切，原河漫滩高出洪水位成为阶地；多次交替形成多级阶地」；
- **要抓住的 2~3 个重点**：真正的地理要点（如「地壳抬升 / 下切侵蚀 / 河漫滩」），**不把教材出处、图名、方向、图号等元信息当要点**；
- **自测（选做）**：用自己的话说形成过程，点「对照重点」只看是否抓到核心要点，不做机械的百分比打分和「未覆盖出处」提示。

首页按主题展示代表图，不再把 94 张图混杂罗列。数据结构与重建方式见 [docs/DATA.md](docs/DATA.md)。

## 数据与隐私

- **不入库**：`data/*.db`、`data/backups/`、`data/private/roster.json`、`teacher_token.txt`（见 `.gitignore`）。
- 仓库只带 `roster.example.json` 示例名单；真实名单请自行准备，可用 `GEO_ROSTER` 指向源码目录之外。
- 学生作答记录只存 `学号|考点` 维度的复习计数，不存姓名；导出默认带脱敏开关。
- 详见 [SECURITY.md](SECURITY.md) 与 [docs/DATA.md](docs/DATA.md)。

## 测试

```bash
node scripts/verify_xuekao_center.js     # 28 项：健康检查 / 登录鉴权 / 地图剥离答案 / 判分与达标 / 图表原理讲解 / 教师接口
node scripts/verify_pro_mode.js          # 13 项：访客不写入 SQLite / 专业版云端落盘 / 重启保留与清零 / 激活码跨设备找回

## 免费体验与专业版（在线演示 `DEMO_MODE=1`）

在线演示版采用「**所有功能免费体验，云端保存进度需专业版**」模式：

- **免费体验**：访客点击链接直接进入，无需学号；每个访客拥有独立临时身份（`g_` 前缀），做题进度只存在服务端当次内存里，落盘与 SQLite 写入时会自动过滤所有 `g_` 键；前端访客身份只放页面内存变量，**刷新或关闭页面即重新申请身份，进度清零**。
- **专业版**：解锁的不是题目而是**云端长期保存进度 + 跨设备同步**。在专业版页输入激活码：
  - 首次输入：创建独立专业档案（`p_` 前缀，进度正常写入 SQLite 与 `data/pro_store.json`），并把当前访客内存中的复习进度迁移进去。
  - 之后再次输入（任何设备）：直接登录同一专业档案并找回全部进度（激活码即钥匙）。
- **收款与发码（人工模式）**：把微信收款码图片放到 `public/pay/pay_qr.png`，价格和微信号用环境变量 `PRO_PRICE`（默认 `99 元 / 永久使用`）和 `PRO_CONTACT` 配置。服务端配置环境变量 `ADMIN_KEY` 后，可用通用脚本在线生成/查询/备份激活码（无需重新部署）：
  ```bash
  export BASE_URL="https://你的链接/?sharecode=XXXX" ADMIN_KEY="管理密钥"
  node scripts/online_codes.js generate 0 10        # 前缀 XK- 的永久激活码（天数填 0 = 永久）
  node scripts/online_codes.js list
  node scripts/online_codes.js backup            # 定期导出线上专业版数据备份到电脑
  ```
  > 在线托管沙盒重建时本地文件有重置风险，请定期执行 `backup` 留存到本地电脑（必要时用 `restore 备份文件` 恢复）。
- **自部署课堂模式（默认）**：不带 `DEMO_MODE` 时保持原「学号 + 姓名」名单登录，行为完全不变。
```

测试使用独立端口 + 临时数据目录 + 临时名单，**不会触碰 `data/` 正式数据**。

## 部署

- systemd 单元、Docker、Nginx 反代与 HTTPS 示例见 [docs/DEPLOY.md](docs/DEPLOY.md)。
- 生产清单：设置 `SECRET`、`TEACHER_TOKEN`；准备 `data/private/roster.json`；把 `data/` 放到持久化卷；反向代理后限制 `/api/teacher/*`、`/api/export` 的来源 IP。

## 相关项目

本仓库是「地球秘境」系列三个独立项目之一：

| 项目 | 定位 |
|---|---|
| **地球秘境**（主项目） | 必修一 21 课时五关闯关 · 学习中心 · 教师看板 · 家长端 · 作品集 · LTI 1.3 |
| **地球秘境 · 学考中心**（本仓库） | 学考 35 考点自主过关 · 图表专项·看原理抓重点 |
| **地球密码** | 高三地理一轮复习与考前特训（浙江选考真题 · 一轮复习学案） |

## 许可

代码 [MIT](LICENSE)；`content/` 与 `public/figs/` 中的题目、讲解与配图用于教学研究，版权归原权利人所有。
