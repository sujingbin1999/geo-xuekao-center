# 安全策略

## 支持的版本

| 版本 | 是否接收安全修复 |
|---|---|
| 1.x（当前） | ✅ |

## 报告漏洞

请**不要**通过公开 Issue 提交安全问题。
请把复现步骤、影响范围、建议修复方式发送给维护者（仓库 Issue 页可找到联系方式），我们会在 72 小时内回复。

## 安全设计说明

| 面 | 措施 |
|---|---|
| 身份 | 学号 + 姓名双因子匹配名单；错误提示不区分「学号不存在」与「姓名不符」之外的细节 |
| 登录限流 | 同 IP 每分钟 40 次，超限返回 429 |
| 令牌 | HMAC-SHA256 截 24 位，`timingSafeEqual` 比较；不在日志/数据库中出现明文 |
| 越权 | 学生接口校验 `sid + tk`，只读写本人记录；教师接口校验 `X-Teacher-Token` 或 `?token=` |
| 答案保护 | 地图接口剥离 `ans` / `why`，判分只在服务端 |
| 静态文件 | 规范化路径后校验前缀，拒绝目录穿越；`X-Content-Type-Options: nosniff` |
| 请求体 | 64 KB 上限，超限丢弃 |
| 备份还原 | 只接受 `geo-YYYYMMDD-HHMMSS.db` 文件名；还原前自动留档 |
| 密钥管理 | `SECRET` / `TEACHER_TOKEN` 走环境变量；`teacher_token.txt` 已列入 `.gitignore` |

## 部署方责任

- 生产环境必须修改默认 `SECRET` 与 `TEACHER_TOKEN`
- 不要把 `data/private/roster.json`、`data/*.db`、`teacher_token.txt` 提交到任何公开仓库
- 教师接口（`/api/teacher/*`、`/api/export`、`/api/backups`、`/api/backup`、`/api/restore`）建议在反向代理层限制来源 IP
- 建议通过 HTTPS 提供服务，避免令牌在明文链路传输

## 已知边界

- 名单制登录是课堂场景的轻量身份，不是强身份认证；学生之间共享学号姓名即可互相登录。如需更强身份请接入学校统一认证或 LTI。
- 无状态令牌不会过期；修改名单或 `SECRET` 后全部旧令牌立即失效。
