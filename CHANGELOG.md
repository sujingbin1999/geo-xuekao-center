# 更新日志

本项目遵循「日期 + 版本」记录，版本号语义化（主.次.修）。

## [1.0.0] - 2026-12-25

### 新增（独立仓库）
- 从「地球秘境 · 公网课堂」拆分为独立项目：自带 `server.js`、`store_sqlite.js`、独立首页与内容子集（考点地图 + 95 张带图注图表 + 103 张配图）
- 独立登录页（学号 + 姓名）与本地记住登录；退出登录
- 教师只读接口：`/api/teacher/summary`（班级概览）、`/api/export?mask=1`（脱敏 CSV）、`/api/backups` / `/api/backup` / `/api/restore`
- 自动备份：启动时 + 每 6 小时检查，每日一份保留 30 天
- 自动化验收脚本 `scripts/verify_xuekao_center.js`（27 项）
- GitHub 发布文件：README、LICENSE、.gitignore、.env.example、CONTRIBUTING、SECURITY、docs/、CI workflow

### 安全加固
- `/api/xuekao/map` 剥离 `ans` / `why`，判分只在服务端 `/api/kp/check` 完成，并随结果返回答案与解析
- 题目索引改为 `考点 k + 题号 id` 联合定位，修复源题号跨考点重复导致的判分串题
- 登录限流（40 次/分/IP）；请求体 64 KB 上限；路径穿越校验；`nosniff`

### 修复
- 读图三步：图注过短时不再把通用要点混入真实要点，改用本步兜底要点
- 首页判分改为完全以服务端结果为准（原先在前端比较答案）

### 测试
- `verify_xuekao_center.js`：27 PASS / 0 FAIL
