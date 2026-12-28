# 数据字典与内容格式

## 1. `content/xuekao_map.json`

```jsonc
{
  "meta": {
    "title": "地球秘境 · 高一地理学考自主过关考点地图",
    "scope": "湘教版必修第一册 · 浙江学业水平合格性考试",
    "levelRule": "core=必考核心(约70%) / base=常考基础(约20%) / known=一般了解(约10%)",
    "passRule": "同一考点连续 2 次答对即点亮「已过」；答错进回炉队列"
  },
  "causes": [ { "tag": "概念混淆", "re": "概念|定义|...", "tip": "回到课本标题性知识点..." } ],
  "chapters": [
    {
      "r": "R1", "title": "第一章 宇宙中的地球",
      "points": [
        {
          "k": "r1k1", "t": "天体与天体系统", "book": "P2—P4",
          "level": "base", "levelName": "常考基础",
          "desc": "知识卡正文…", "pit": "易错提醒…", "qCount": 3,
          "questions": [
            { "id": "l1_1", "stage": "l1", "stem": "题干…", "opts": ["A","B","C","D"],
              "ans": [3], "why": "解析…",
              "img": ["/figs/rv/q_solar_zones.png"], "figCap": "图注…" }
          ]
        }
      ]
    }
  ],
  "summary": { "chapters": 5, "points": 40, "questions": 140 }
}
```

| 字段 | 说明 |
|---|---|
| `chapters[].r` | 对应复习课编号（R1—R5），前端作为 `lesson` 参数回传 |
| `points[].k` | 考点唯一键（`r1k1` = R1 第 1 考点） |
| `points[].level` | `core` / `base` / `known`，决定达标所需连续答对次数 |
| `questions[].id` | 源题号，**跨考点会重复**，服务端以 `k + '|' + id` 定位 |
| `questions[].ans` | 正确选项下标数组（学考题均为单选，`[i]`） |
| `questions[].img` | 可选，字符串或字符串数组，路径相对 `public/` |
| `questions[].figCap` | 可选，题图图注 |

## 2. `content/figure_index.json`

```jsonc
{
  "version": 1,
  "labels": { "contour": "等值线图", "chart": "统计图", "region": "区域图", "landscape": "景观/示意图" },
  "total": 95,
  "items": [
    { "src": "/figs/ch1/xxx.png", "name": "xxx.png", "type": "chart", "label": "统计图",
      "cap": "图注文字（真实图注，仅作图片检索，不作评分要点）", "dir": "figs/ch1", "confidence": "high" }
  ]
}
```

- 本仓库只收录 `confidence=high` 且带非空 `cap` 的 94 张图；`public/figs/` 同时包含真题等题图，共 177 个文件（15.1 MB）。
- 图表专项的讲解与重点来自 `content/figure_guide.json`（39 个主题，覆盖全部 94 张图），由图注归类后人工编写「原理与形成过程」与 2~3 个地理重点；**不再把图注按标点切分当要点**，因此教材出处、图名、方向、图号等元信息不会出现在要点或未覆盖提示中。可用 `node scripts/build_figure_guide.js --check` 校验全覆盖。

## 3. 数据库 `data/xuekao.db`

SQLite（WAL 模式），由 `store_sqlite.js` 管理：

```sql
CREATE TABLE kv (store TEXT NOT NULL, k TEXT NOT NULL, v TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (store, k));
CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);
```

| store | key | value（JSON） |
|---|---|---|
| `review` | `学号|考点k` | `{reps, interval, due, right, total, lastTs, lastOk}` |
| `review` | `学号|__streak` | `{days, best, lastDay, repairs?, lastRepair?}` |

备份文件：`data/backups/geo-YYYYMMDD-HHMMSS.db`，保留最近 30 份。

## 4. 名单 `data/private/roster.json`

```json
{ "classes": { "高一(1)班": [["20260101", "张三"], ["20260102", "李四"]] } }
```

- 学号与姓名会做「去空白」归一化（全角/半角空格、制表符）；
- 改名单后令牌派生密钥会变化，已登录学生需要重新登录（HMAC 密钥由名单派生）；
- 仓库只提供 `roster.example.json`，真实名单不入库。

## 5. 导出 CSV 字段

`/api/export?token=...&mask=1`：

`学号, 姓名, 班级, 考点, 章节, 状态(已过/练习中), 作答次数, 答对次数, 掌握度%, 最近一次(对/错)`
