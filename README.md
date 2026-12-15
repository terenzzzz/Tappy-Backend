# Tappy Backend

纯 Node.js API 服务（MongoDB）。提供账号注册 / 登录，以及按键数据上报与查询。

同级独立仓库：`tappy-mac`、`tappy-web`。

## 要求

- Node.js 18+
- 本机已安装并运行 MongoDB（如 `brew services start mongodb-community`），或可用的远程实例

## 环境变量

从项目根目录的 `.env` 读取（可复制 `.env.example`）：

```bash
cp .env.example .env
```

| 变量 | 默认 | 说明 |
|------|------|------|
| `PORT` | `3847` | 监听端口 |
| `MONGODB_URI` | `mongodb://127.0.0.1:27017` | MongoDB 连接串 |
| `MONGODB_DB` | `tappy` | 数据库名 |
| `JWT_SECRET` | 开发用占位 | 会话 token 签名密钥（生产务必更换） |
| `JWT_TTL_MS` | `2592000000`（30 天） | 会话有效期（毫秒） |

## 运行

```bash
# 确保 MongoDB 已启动
cp .env.example .env   # 首次
npm install
npm run dev
```

默认监听：`http://127.0.0.1:3847`

生产：

```bash
npm start
```

## 认证

- **网页会话**：注册 / 登录后获得 JWT `token`（`Authorization: Bearer tpss_…`）
- **API Key**：账号共用一把（`X-Api-Key` 或 Bearer），Web / macOS / 其他客户端均可使用
- **设备**：各客户端本地生成并持久化 `deviceId`，上报时放进请求体；查询可用 `?device=` 过滤，省略则跨设备求和

## API

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/api/health` | 健康检查 |
| `POST` | `/api/v1/signup` | 注册（username + password） |
| `POST` | `/api/v1/login` | 登录 |
| `GET` | `/api/v1/users/current` | 当前用户 |
| `GET` | `/api/v1/users/current/api_key` | 查询当前 API Key（登录后可重复查看） |
| `POST` | `/api/v1/users/current/api_key/rotate` | 轮换 API Key |
| `POST` | `/api/v1/heartbeats` | 上传某日按键 / 组合键次数快照（含 `deviceId`） |
| `GET` | `/api/v1/devices` | 本账号已上报过的设备列表 |
| `GET` | `/api/v1/summary?day=&device=` | 当日汇总（可按设备） |
| `GET` | `/api/v1/counts?day=&device=` | 全键计数 |
| `GET` | `/api/v1/combos?day=&device=` | 组合键统计 |
| `GET` | `/api/v1/history?from=&to=&device=` | 按日趋势 |
| `GET` | `/api/v1/key/:code/history` | 单键历史（支持 `?device=`） |

### Heartbeat 示例

```bash
curl -s http://127.0.0.1:3847/api/v1/heartbeats \
  -H "Content-Type: application/json" \
  -H "X-Api-Key: tp_xxx" \
  -d '{
    "day": "2026-03-15",
    "deviceId": "mac-uuid-xxxx",
    "deviceName": "MacBook Pro",
    "platform": "macos",
    "keys": [{"keyCode": 0, "keyName": "A", "count": 120}],
    "combos": []
  }'
```

- `deviceId`：可选；省略时记为 `default`（兼容旧客户端）
- `deviceName` / `platform`：可选元数据，用于设备列表展示
- 同设备同日仍按绝对快照 + `$max` 合并；跨设备查询默认 `$sum`

### 注册示例

```bash
curl -s http://127.0.0.1:3847/api/v1/signup \
  -H 'Content-Type: application/json' \
  -d '{"username":"alice","password":"secret123"}'
```

### 登录示例

```bash
curl -s http://127.0.0.1:3847/api/v1/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"alice","password":"secret123"}'
```
