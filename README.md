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
| `GET` | `/api/v1/leaderboard?period=day\|week&metric=keyboard\|mouse&day=&limit=` | 排行榜（仅包含已加入的用户） |
| `POST` | `/api/v1/client_auth` | 客户端登录授权·第 1 步（网页 `/connect` 调用，需会话 token） |
| `POST` | `/api/v1/client_auth/exchange` | 客户端登录授权·第 2 步：用一次性 `code` 换 API Key（公开） |
| `GET` | `/api/v1/releases/latest?platform=windows\|macos` | 某平台最新版本（公开，供桌面客户端检查更新）；未配置返回 `404 no_release` |
| `GET` | `/api/v1/releases` | 两个平台的最新版本 `{ windows, macos }`（公开，供网页下载按钮使用）；未配置的平台为 `null` |
| `POST` | `/api/v1/heartbeats` | 上传某日按键 / 组合键 / 鼠标快照（含 `deviceId`） |
| `GET` | `/api/v1/devices` | 本账号已上报过的设备列表（含名称、平台、最近上报时间） |
| `GET` | `/api/v1/summary?day=&device=` | 当日汇总（可按设备） |
| `GET` | `/api/v1/counts?day=&device=` | 全键计数 |
| `GET` | `/api/v1/combos?day=&device=` | 组合键统计 |
| `GET` | `/api/v1/history?from=&to=&device=` | 按日趋势 |
| `GET` | `/api/v1/key/:code/history` | 单键历史（支持 `?device=`） |
| `GET` | `/api/v1/mouse?day=&device=` | 当日鼠标统计（点击 / 滚轮 / 移动距离，含各设备拆分） |
| `GET` | `/api/v1/mouse/history?from=&to=&device=` | 鼠标按日趋势 |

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

- `mouse`：可选，当日鼠标**绝对累计值**（见下方「鼠标统计」）；`keys` / `combos` / `mouse` 至少要有一项
- `deviceId`：可选；省略 / 为空时记为 `default`（兼容旧客户端）。仅允许字母、数字及 `. _ : -`，最长 128 字符，否则返回 `400 invalid_device_id`（**不会**回退为 `default`）
- `deviceName` / `platform`：可选元数据，用于设备列表展示。`platform` 约定为 `macos` / `windows` / `linux`。未携带时不会清空已保存的值
- 同设备同日仍按绝对快照 + `$max` 合并；跨设备查询默认 `$sum`

### 鼠标统计

心跳里可附带可选的 `mouse` 对象，各字段均可省略，只更新提供的字段：

```json
{
  "day": "2026-12-17",
  "deviceId": "mac-uuid-xxxx",
  "mouse": {
    "clicks": { "left": 1200, "right": 80, "middle": 5, "back": 30, "forward": 14, "other": 0, "double": 86 },
    "scroll": { "up": 3000, "down": 3400 },
    "distancePx": 5230000
  }
}
```

- `clicks` 各键：`left` 左键、`right` 右键、`middle` 中键（滚轮按下）、`back` / `forward` 侧键后退 / 前进（按钮 4 / 5）、`other` 其余按键；总数 `total` 为这六项之和。
- `clicks.double`（可选）：左键**双击次数**（一次双击计 1）。由客户端按时间窗判定后上报；两次单击仍计入 `left`，因此 `double` **不计入** `total`。也可用顶层别名 `doubleClicks` / `double_clicks`。
- 数值必须是非负数，否则返回 `400 invalid_mouse`；小数会向下取整。`distance_px` 也可作为 `distancePx` 的别名。
- 存储在 `daily_mouse_stats`，唯一键 `userId + deviceId + day`；同设备同日按字段取 `$max`，较小的旧快照不会回退；跨设备查询求和。
- 只保存聚合计数，**不保存**点击坐标或移动轨迹。
- 响应里 `synced_mouse` 表示本次是否写入了鼠标数据。

`GET /api/v1/mouse?day=&device=` 返回示例：

```json
{
  "day": "2026-12-17",
  "deviceId": null,
  "clicks": { "left": 1200, "right": 80, "middle": 5, "back": 30, "forward": 14, "other": 0, "double": 86, "total": 1329 },
  "scroll": { "up": 3000, "down": 3400, "total": 6400 },
  "distancePx": 5230000,
  "byDevice": [{ "deviceId": "mac-uuid-xxxx", "clicks": 1297, "scroll": 6400, "distancePx": 5230000 }]
}
```

`GET /api/v1/mouse/history?from=&to=&device=` 返回 `days: [{ day, clicks, clicksLeft, clicksRight, clicksMiddle, clicksBack, clicksForward, clicksOther, clicksDouble, scroll, scrollUp, scrollDown, distancePx }]`，默认最近 30 天；没有鼠标数据的日期不会出现。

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
- `metric=keyboard`（默认）：总数为各键 `count` 之和（与 `summary.total` 同口径，不含组合键）；`metric=mouse`：总数为各设备、各天点击数之和（左 / 右 / 中 / 前进 / 后退 / 其他，不含滚轮与移动距离），取自 `daily_mouse_stats`；其他取值返回 `400 invalid_metric`，响应里会带回 `metric`。总数为 0 的用户不上榜。次数相同并列同一名次（1, 2, 2, 4）。
- 匿名用户显示为稳定别名 `匿名用户 #XXXX`（由 `userId` 经 HMAC 派生，不可反推），非匿名显示用户名。响应**不含**任何用户 id。
- `limit` 默认 50、最大 100；`me` 返回当前用户自己的名次（已加入且有数据时），即使不在前 N 名内。

### 客户端网页登录（免复制 API Key）

桌面客户端可以加一个「登录」按钮：打开浏览器登录，网页授权后自动把 API Key 交给客户端。采用 **本机回环回调 + PKCE**（[RFC 8252](https://datatracker.ietf.org/doc/html/rfc8252) / [RFC 7636](https://datatracker.ietf.org/doc/html/rfc7636)）。**原有的「手动粘贴 API Key」方式完全保留**，两种方式可并存，客户端建议在登录按钮旁保留「手动输入 API Key」入口。

```
客户端                              浏览器                               后端
 │ 1. 随机生成 code_verifier / state，算出 code_challenge
 │ 2. 在 127.0.0.1:<随机端口> 起临时 HTTP 服务，监听 /callback
 │ 3. 打开浏览器 ──────────────────► https://tappy.terenzzzz.cn/connect?...
 │                                   4. 未登录先登录；点「授权」 ──────► POST /api/v1/client_auth
 │                                   5. ◄── redirect_url（含一次性 code）
 │ ◄──────────── 6. 浏览器跳转 http://127.0.0.1:<端口>/callback?code=…&state=…
 │ 7. 校验 state，用 code + code_verifier 换 Key ───────────────────► POST /api/v1/client_auth/exchange
 │ 8. 保存 api_key，关闭临时服务，提示「已登录」
```

#### 第 1 步：客户端打开浏览器

`GET https://tappy.terenzzzz.cn/connect`（用系统默认浏览器打开），查询参数：

| 参数 | 必填 | 说明 |
|------|------|------|
| `redirect_uri` | 是 | 客户端本机回调地址，如 `http://127.0.0.1:51234/callback`。**只允许** `http` 且主机为 `127.0.0.1` / `localhost` / `[::1]`，不得带用户名密码或 `#fragment`；端口由客户端随机选取（可用 0 让系统分配后再读取） |
| `state` | 是 | 客户端生成的随机串（8–256 字符），回调时原样带回，**客户端必须校验**，防 CSRF |
| `code_challenge` | 是 | `base64url(SHA256(code_verifier))`，不带 `=` 填充，固定 43 字符 |
| `code_challenge_method` | 是 | 固定为 `S256` |

`code_verifier`：客户端生成的随机串，43–128 字符，字符集 `[A-Za-z0-9-._~]`（建议 32 字节随机数做 base64url，得 43 字符）。**只保存在客户端内存里，不要放进 URL。**

#### 第 2 步：接收回调

用户在网页点「授权」后，浏览器被重定向到：

- 成功：`{redirect_uri}?code=<一次性授权码>&state=<原 state>`
- 用户取消：`{redirect_uri}?error=access_denied&state=<原 state>`

客户端的临时服务收到请求后：

1. 校验 `state` 与第 1 步生成的一致，不一致则丢弃。
2. 返回一个简单的 HTML 页面（如「登录成功，可以回到 Tappy 了」），浏览器里的页面就停在这里。
3. 有 `error` 参数则结束流程；否则进入第 3 步。
4. 收到一次回调后就关闭临时服务；建议设置 2–5 分钟总超时。

授权码 `code` **60 秒内有效、只能使用一次**，并且绑定了 `redirect_uri` 与 `code_challenge`。

#### 第 3 步：用 code 换 API Key

`POST /api/v1/client_auth/exchange`（无需认证，`Content-Type: application/json`）

```json
{
  "code": "<回调里的 code>",
  "code_verifier": "<第 1 步生成的 code_verifier>",
  "redirect_uri": "http://127.0.0.1:51234/callback"
}
```

`redirect_uri` 须与第 1 步完全一致。成功返回 `200`：

```json
{ "api_key": "tp_xxx", "username": "alice", "email": "alice@example.com" }
```

拿到 `api_key` 后与手动粘贴的效果完全一样：保存到客户端本地配置，之后上报 `heartbeats` 时用 `X-Api-Key` 即可。`email` 旧账号可能为 `null`。

错误响应（JSON，`error` 为机器可读码，`message` 为中文提示）：

| HTTP | `error` | 含义 / 建议处理 |
|------|---------|-----------------|
| 400 | `invalid_request` | 缺少参数，或 `code_verifier` 长度不在 43–128 |
| 400 | `invalid_code` | 授权码不存在、已过期（60 秒）或已被使用 → 提示用户重新点登录 |
| 400 | `invalid_verifier` | `code_verifier` 与 `code_challenge` 不匹配 |
| 400 | `redirect_uri_mismatch` | 与第 1 步的 `redirect_uri` 不一致 |
| 409 | `api_key_unavailable` | 旧账号尚未保存可查看的 Key → 提示用户先到网页「账号设置」重新生成一次 API Key，或改用手动粘贴 |

> 授权码**每次尝试都会被消耗**（无论成功与否），任何失败都需要让用户重新走一遍登录流程。

#### 网页端 `POST /api/v1/client_auth`（仅供 `/connect` 页面使用，客户端不要调用）

需要网页登录会话 token（`Authorization: Bearer tpss_…`），用 API Key 调用会返回 `403 session_required`。请求体 `redirect_uri` / `state` / `code_challenge` / `code_challenge_method`，成功返回 `{ "redirect_url": "...", "expires_in": 60 }`；`400 invalid_redirect_uri` / `invalid_state` / `invalid_code_challenge`，`409 api_key_unavailable`。

#### 客户端伪代码（JavaScript，其他语言同理）

```js
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";

const b64url = (buf) => buf.toString("base64url");
const verifier = b64url(randomBytes(32));                        // 43 字符
const challenge = b64url(createHash("sha256").update(verifier).digest());
const state = b64url(randomBytes(16));

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname !== "/callback") return res.writeHead(404).end();
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end("<h2>登录成功，可以回到 Tappy 了</h2>");
  server.close();
  if (url.searchParams.get("state") !== state) return;           // 校验 state
  if (url.searchParams.get("error")) return;                     // 用户取消
  const r = await fetch("https://tappy.terenzzzz.cn/api/v1/client_auth/exchange", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code: url.searchParams.get("code"),
      code_verifier: verifier,
      redirect_uri: redirectUri
    })
  });
  const { api_key, username } = await r.json();                  // 保存 api_key
});

let redirectUri;
server.listen(0, "127.0.0.1", () => {
  redirectUri = `http://127.0.0.1:${server.address().port}/callback`;
  const q = new URLSearchParams({
    redirect_uri: redirectUri, state,
    code_challenge: challenge, code_challenge_method: "S256"
  });
  openInBrowser(`https://tappy.terenzzzz.cn/connect?${q}`);      // 系统默认浏览器
});
```

#### 安全说明

- API Key **从不出现在 URL 中**；浏览器地址栏和历史记录里只有一次性 `code`。
- PKCE：即使本机其他进程抢先监听了回调端口截获 `code`，没有 `code_verifier` 也换不到 Key。
- `redirect_uri` 只允许本机回环地址，网页授权需要用户明确点击「授权」。
- 授权码数据存放在 `client_auth_codes` 集合，带 TTL 索引，过期自动清理。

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

## 客户端版本发布

版本信息统一配置在 `.env`，客户端检查更新与网页下载按钮共用同一份：

```
RELEASE_MACOS_VERSION=1.1.0
RELEASE_MACOS_URL=https://github.com/…/Tappy-1.1.0.dmg
RELEASE_MACOS_NOTES=更新说明（最多 200 字）
RELEASE_WINDOWS_VERSION=
RELEASE_WINDOWS_URL=
RELEASE_WINDOWS_NOTES=
```

`version` 须为 `x.y.z`，`url` 须为 http(s) 地址。发新版本只需改这里并重启后端（`pm2 restart tappy-api`）。
