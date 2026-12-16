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
| `POST` | `/api/v1/signup` | 注册（email + username + password） |
| `POST` | `/api/v1/login` | 登录（用户名或邮箱 + password） |
| `GET` | `/api/v1/users/current` | 当前用户 |
| `GET` | `/api/v1/users/current/api_key` | 查询当前 API Key（登录后可重复查看） |
| `POST` | `/api/v1/users/current/api_key/rotate` | 轮换 API Key |
| `POST` | `/api/v1/users/current/leaderboard` | 设置排行榜偏好：`{"opt_in": bool, "anonymous": bool}`（可只传一项） |
| `GET` | `/api/v1/leaderboard?period=day\|week&day=&limit=` | 排行榜（仅包含已加入的用户） |
| `POST` | `/api/v1/heartbeats` | 上传某日按键 / 组合键次数快照（含 `deviceId`） |
| `GET` | `/api/v1/devices` | 本账号已上报过的设备列表（含名称、平台、最近上报时间） |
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

- `deviceId`：可选；省略 / 为空时记为 `default`（兼容旧客户端）。仅允许字母、数字及 `. _ : -`，最长 128 字符，否则返回 `400 invalid_device_id`（**不会**回退为 `default`）
- `deviceName` / `platform`：可选元数据，用于设备列表展示。`platform` 约定为 `macos` / `windows` / `linux`。未携带时不会清空已保存的值
- 同设备同日仍按绝对快照 + `$max` 合并；跨设备查询默认 `$sum`

### 设备

- 服务端**不识别**设备，设备 ID、名称、平台均由客户端上报；`deviceId` 由客户端首次运行时在本机生成并持久化。重装系统或清除配置会被当作新设备。
- 每次 `heartbeats` 会按「账号 + `deviceId`」更新 `devices` 集合，并把 `lastSeenAt` 设为**服务端收到请求的时间**。
- 存储：`daily_key_counts` / `daily_combo_counts` 的唯一键为 `userId + deviceId + day + 键`，不同设备互不覆盖。
- `default` 来源：旧客户端不带 `deviceId` 的上报，以及启动时对没有 `deviceId` 字段的历史行做的迁移。设备列表中没有名称的 `default` 显示为「未知设备」。
- 把 `default` 数据归到某台真实设备需手工迁移（改写对应行的 `deviceId`）。同一天两边都有数据时不要直接相加：旧快照通常已包含在新设备的快照里，应按 `$max` 合并。

`GET /api/v1/devices` 返回示例：

```json
{
  "devices": [
    {
      "deviceId": "mac-uuid-xxxx",
      "deviceName": "Terenz Mac Studio",
      "platform": "macos",
      "lastSeenAt": "2026-12-16T01:07:47.900Z",
      "createdAt": "2026-12-16T00:57:13.055Z"
    }
  ]
}
```

按键数据里出现、但 `devices` 集合中没有记录的设备 ID 也会列出（`lastSeenAt` 取其按键数据的最后更新时间）。

### 排行榜

- **默认不参与**：用户需主动 `opt_in: true` 才会出现在榜单；`anonymous` 默认为 `true`。偏好存放在 `users.leaderboardOptIn` / `users.leaderboardAnonymous`，`GET /api/v1/users/current` 会在 `leaderboard` 字段里返回。
- `period=day`（默认）统计 `day` 当天；`period=week` 统计以 `day` 结尾的最近 7 天（含当天）。`day` 省略时取服务器今天，网页端会传浏览器本地日期以与上报的 `day` 对齐。
- 总数为各键 `count` 之和（与 `summary.total` 同口径，不含组合键）；总数为 0 的用户不上榜。次数相同并列同一名次（1, 2, 2, 4）。
- 匿名用户显示为稳定别名 `匿名用户 #XXXX`（由 `userId` 经 HMAC 派生，不可反推），非匿名显示用户名。响应**不含**任何用户 id。
- `limit` 默认 50、最大 100；`me` 返回当前用户自己的名次（已加入且有数据时），即使不在前 N 名内。

### 账号规则

注册（`POST /api/v1/signup`）：

| 字段 | 规则 | 错误码 |
|------|------|--------|
| `username` | 2–64 个字符，仅字母、数字及 `_ - .` | `400 invalid_username` / `409 username_taken` |
| `password` | 6–128 个字符，且至少含一个英文字母 | `400 invalid_password` |
| `email` | **必填**，需为有效邮箱格式（最长 254）；**一个邮箱只能注册一个账号**，不区分大小写 | `400 invalid_email` / `409 email_taken` |

- 邮箱唯一性依赖 `users.emailLower` 上的唯一（部分）索引。启动时会为已有用户补写 `emailLower`；若历史数据里存在重复邮箱，索引创建会失败并在日志里打印警告（服务照常启动，此时仅靠注册时的查重保证唯一）。
- 旧账号可能没有邮箱，只能用用户名登录。

登录（`POST /api/v1/login`）：`username` 字段既可填用户名，也可填邮箱（含 `@` 时按邮箱查找，不区分大小写；`account` 作为同义字段也可使用）。账号或密码错误统一返回 `401 invalid_credentials`「账号或密码错误」。

### 注册示例

```bash
curl -s http://127.0.0.1:3847/api/v1/signup \
  -H 'Content-Type: application/json' \
  -d '{"email":"alice@example.com","username":"alice","password":"secret123"}'
```

### 登录示例

```bash
# 用户名
curl -s http://127.0.0.1:3847/api/v1/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"alice","password":"secret123"}'

# 或邮箱
curl -s http://127.0.0.1:3847/api/v1/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"alice@example.com","password":"secret123"}'
```
