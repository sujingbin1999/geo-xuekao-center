# 部署指南

## 0. 前置

- Node.js ≥ 20（推荐 22，自带 `node:sqlite`；低于 22 会自动降级为 JSON 文件存储）
- 一台可被学生访问的主机（校内服务器 / 云主机 / 容器）
- 无需 `npm install`（零依赖）

## 1. 目录与数据准备

```bash
sudo mkdir -p /opt/geo-xuekao && cd /opt/geo-xuekao
# 放入仓库文件（git clone 或 scp）
cp data/private/roster.example.json data/private/roster.json
# 编辑 roster.json：{"classes":{"高一(1)班":[["学号","姓名"], ...]}}
```

名单格式兼容两种写法：

```json
{ "classes": { "高一(1)班": [["20260101", "张三"], ["20260102", "李四"]] } }
```
```json
{ "高一(1)班": [{ "sid": "20260101", "name": "张三" }] }
```

## 2. 环境变量

```bash
export PORT=3200
export SECRET="$(head -c 32 /dev/urandom | base64)"     # 生产必须设置
export TEACHER_TOKEN="你的教师口令"                      # 不设则自动生成到 teacher_token.txt
# 可选：把数据放到独立卷
export GEO_DATA_DIR=/var/lib/geo-xuekao
# 可选：名单放在源码目录之外
export GEO_ROSTER=/etc/geo/roster.json
```

## 3. systemd（推荐）

`/etc/systemd/system/geo-xuekao.service`：

```ini
[Unit]
Description=Geo Xuekao Center
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/geo-xuekao
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=3
Environment=PORT=3200
Environment=SECRET=请替换为随机长串
Environment=TEACHER_TOKEN=请替换为教师口令
Environment=GEO_DATA_DIR=/var/lib/geo-xuekao

[Install]
WantedBy=multi-user.target
```

```bash
sudo mkdir -p /var/lib/geo-xuekao && sudo chown -R $USER /var/lib/geo-xuekao
sudo systemctl daemon-reload && sudo systemctl enable --now geo-xuekao
curl -s http://127.0.0.1:3200/api/health
```

## 4. Docker

```dockerfile
FROM node:22-alpine
WORKDIR /app
COPY . .
ENV PORT=3200 GEO_DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 3200
CMD ["node", "server.js"]
```

```bash
docker build -t geo-xuekao .
docker run -d --name geo-xuekao -p 3200:3200 \
  -e SECRET=请替换 -e TEACHER_TOKEN=请替换 \
  -v geo-xuekao-data:/data geo-xuekao
```

## 5. Nginx 反向代理 + HTTPS

```nginx
server {
    listen 443 ssl;
    server_name xuekao.example.edu.cn;
    ssl_certificate     /etc/ssl/fullchain.pem;
    ssl_certificate_key /etc/ssl/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3200;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }

    # 教师接口建议限制来源（校内网段 / 办公 IP）
    location ~ ^/(api/teacher/|api/export|api/backups|api/backup|api/restore) {
        allow 10.0.0.0/8;
        deny all;
        proxy_pass http://127.0.0.1:3200;
        proxy_set_header Host $host;
    }
}
```

## 6. 上线检查清单

- [ ] `SECRET`、`TEACHER_TOKEN` 已改成强随机值
- [ ] `data/private/roster.json` 已放入真实名单且不入库
- [ ] `data/` 在持久化目录（容器用卷）
- [ ] `curl /api/health` 返回 `ok:true`，`store:"sqlite"`，`points:40`，`questions:140`
- [ ] 用真实学号登录、答一题、刷新后状态仍在
- [ ] 教师口令可访问 `/api/teacher/summary`，学生令牌访问被拒 403
- [ ] `data/backups/` 出现当日备份
- [ ] 反代已对教师接口做来源限制
