import "./env.js";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import {
  combosFor,
  connectDb,
  countsFor,
  createClientAuthCode,
  createUser,
  exchangeClientAuthCode,
  getApiKeyForUser,
  getLeaderboardSettings,
  historyFor,
  isLoopbackRedirect,
  keyHistoryFor,
  leaderboardFor,
  listDevices,
  loginUser,
  mouseFor,
  mouseHistoryFor,
  normalizeDeviceId,
  pingDb,
  rotateApiKey,
  setLeaderboardSettings,
  summaryFor,
  touchDevice,
  upsertDayCombos,
  upsertDayCounts,
  upsertDayMouse
} from "./db.js";
import { requireApiKey } from "./auth.js";

const app = new Hono();
const port = Number(process.env.PORT || 3847);

app.use(
  "*",
  cors({
    origin: "*",
    allowHeaders: ["Content-Type", "Authorization", "X-Api-Key"],
    allowMethods: ["GET", "POST", "OPTIONS"]
  })
);

app.get("/", (c) =>
  c.json({
    service: "tappy-backend",
    version: "1.2.0",
    docs: {
      signup: "POST /api/v1/signup",
      login: "POST /api/v1/login",
      health: "GET /api/health",
      devices: "GET /api/v1/devices",
      leaderboard: "GET /api/v1/leaderboard?period=day|week&metric=keyboard|mouse",
      client_auth: "POST /api/v1/client_auth/exchange",
      release: "GET /api/v1/releases/latest?platform=windows|macos",
      releases: "GET /api/v1/releases",
      auth: "X-Api-Key / Bearer <api_key> / Bearer <session token>"
    }
  })
);

app.get("/api/health", async (c) => {
  const checkedAt = new Date().toISOString();
  let database = "ok";
  let dbLatencyMs = null;
  try {
    dbLatencyMs = await pingDb();
  } catch {
    database = "error";
  }
  const ok = database === "ok";
  return c.json(
    {
      ok,
      service: "tappy-backend",
      version: "1.2.0",
      database,
      dbLatencyMs,
      checkedAt
    },
    ok ? 200 : 503
  );
});

/** Public. Valid release for a platform, or an { error } describing why there is none. */
function resolveRelease(platform) {
  const release = releaseFor(platform);
  if (!release) {
    return { status: 400, error: "unknown_platform", message: "platform 须为 windows 或 macos" };
  }
  if (!release.version || !release.url) {
    return { status: 404, error: "no_release", message: "尚未发布该平台的版本" };
  }
  if (!isReleaseVersion(release.version) || !isPublicHttpUrl(release.url)) {
    return { status: 500, error: "invalid_release", message: "版本号或下载地址无效" };
  }
  return {
    release: {
      platform,
      version: release.version,
      url: release.url,
      notes: release.notes.slice(0, 200)
    }
  };
}

/** Desktop clients compare this with their own version and prompt to download. */
app.get("/api/v1/releases/latest", (c) => {
  const platform = String(c.req.query("platform") || "").trim();
  const result = resolveRelease(platform);
  if (result.error) {
    return c.json({ error: result.error, message: result.message }, result.status);
  }
  return c.json(result.release);
});

/**
 * Public. Latest version / download URL for every platform in one call (used by the website).
 * A platform without a valid release is `null`.
 */
app.get("/api/v1/releases", (c) => {
  const pick = (platform) => resolveRelease(platform).release ?? null;
  return c.json({ windows: pick("windows"), macos: pick("macos") });
});

function releaseFor(platform) {
  const key = platform === "windows" ? "WINDOWS" : platform === "macos" ? "MACOS" : "";
  if (!key) return null;
  return {
    version: String(process.env[`RELEASE_${key}_VERSION`] || "").trim(),
    url: String(process.env[`RELEASE_${key}_URL`] || "").trim(),
    notes: String(process.env[`RELEASE_${key}_NOTES`] || "").trim()
  };
}

function isReleaseVersion(version) {
  return /^\d+\.\d+\.\d+$/.test(version);
}

function isPublicHttpUrl(raw) {
  try {
    const url = new URL(raw);
    return (url.protocol === "https:" || url.protocol === "http:") && Boolean(url.hostname);
  } catch {
    return false;
  }
}

function validateUsername(username) {
  if (!username || username.length < 2 || username.length > 64) {
    return "用户名长度需为 2–64 个字符";
  }
  if (!/^[a-zA-Z0-9_\-.]+$/.test(username)) {
    return "用户名仅允许字母、数字以及 _ - .";
  }
  return null;
}

function validatePassword(password) {
  if (!password || password.length < 6 || password.length > 128) {
    return "密码长度需为 6–128 个字符";
  }
  if (!/[a-zA-Z]/.test(password)) {
    return "密码需至少包含一个英文字母";
  }
  return null;
}

function validateEmail(email) {
  if (!email) return "请输入邮箱";
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return "邮箱格式不正确";
  }
  return null;
}

/** Register with username + password → returns API key once. */
app.post("/api/v1/signup", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const username = String(body.username || "").trim();
  const password = String(body.password || "");
  const email = String(body.email || "").trim();

  const usernameError = validateUsername(username);
  if (usernameError) {
    return c.json({ error: "invalid_username", message: usernameError }, 400);
  }
  const passwordError = validatePassword(password);
  if (passwordError) {
    return c.json({ error: "invalid_password", message: passwordError }, 400);
  }
  const emailError = validateEmail(email);
  if (emailError) {
    return c.json({ error: "invalid_email", message: emailError }, 400);
  }

  try {
    const user = await createUser(username, password, email);
    return c.json({
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        createdAt: user.createdAt
      },
      api_key: user.apiKey,
      token: user.token,
      message: "注册成功。网页使用会话 token；API Key 全平台通用，登录后可再次查看。"
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message === "USERNAME_TAKEN") {
      return c.json({ error: "username_taken", message: "用户名已被占用" }, 409);
    }
    if (message === "EMAIL_TAKEN") {
      return c.json({ error: "email_taken", message: "该邮箱已被注册" }, 409);
    }
    return c.json({ error: "signup_failed", message: "注册失败，请稍后重试" }, 500);
  }
});

/** Login with username + password → returns a JWT session token (API key unchanged). */
app.post("/api/v1/login", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  // Accept a username or an email in the `username` field (`account` is an alias).
  const account = String(body.username || body.account || "").trim();
  const password = String(body.password || "");

  if (!account || !password) {
    return c.json({ error: "invalid_credentials", message: "请输入用户名或邮箱和密码" }, 400);
  }

  try {
    const user = await loginUser(account, password);
    if (!user) {
      return c.json({ error: "invalid_credentials", message: "账号或密码错误" }, 401);
    }
    return c.json({
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        api_key_prefix: user.apiKeyPrefix,
        createdAt: user.createdAt
      },
      token: user.token,
      message: "登录成功。网页使用会话 token；API Key 全平台通用。"
    });
  } catch (err) {
    return c.json({ error: "login_failed", message: "登录失败，请稍后重试" }, 500);
  }
});

/**
 * Desktop-client login (loopback + PKCE). Step 2: the client exchanges the one-time
 * code for the account API key. Public on purpose; the code + PKCE verifier are the proof.
 */
app.post("/api/v1/client_auth/exchange", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const code = String(body.code || "");
  const codeVerifier = String(body.code_verifier || "");
  const redirectUri = String(body.redirect_uri || "");
  if (!code || codeVerifier.length < 43 || codeVerifier.length > 128 || !redirectUri) {
    return c.json(
      { error: "invalid_request", message: "缺少 code / code_verifier / redirect_uri" },
      400
    );
  }
  const result = await exchangeClientAuthCode({ code, codeVerifier, redirectUri });
  if (result.error === "api_key_unavailable") {
    return c.json(
      {
        error: "api_key_unavailable",
        message: "旧账号尚未加密保存 Key，请先在网页账号设置里重新生成一次 API Key"
      },
      409
    );
  }
  if (result.error) {
    return c.json(
      { error: result.error, message: "授权码无效、已过期或已被使用，请重新登录" },
      400
    );
  }
  return c.json({
    api_key: result.apiKey,
    username: result.username,
    email: result.email
  });
});

const api = new Hono();
api.use("*", requireApiKey);

/**
 * Desktop-client login, step 1 (called by the web /connect page after the user clicks
 * "authorize"). Needs a web session token. Returns the loopback URL to redirect to.
 */
api.post("/client_auth", async (c) => {
  if (c.get("authType") !== "session") {
    return c.json(
      { error: "session_required", message: "请使用网页登录会话授权客户端" },
      403
    );
  }
  const user = c.get("user");
  const body = await c.req.json().catch(() => ({}));
  const redirectUri = String(body.redirect_uri || "");
  const state = String(body.state || "");
  const codeChallenge = String(body.code_challenge || "");

  if (!isLoopbackRedirect(redirectUri)) {
    return c.json(
      {
        error: "invalid_redirect_uri",
        message: "redirect_uri 仅允许 http://127.0.0.1 / localhost / [::1]"
      },
      400
    );
  }
  if (state.length < 8 || state.length > 256) {
    return c.json({ error: "invalid_state", message: "state 长度需为 8–256" }, 400);
  }
  if (body.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) {
    return c.json(
      {
        error: "invalid_code_challenge",
        message: "需提供 PKCE：code_challenge_method=S256，code_challenge 为 SHA-256 的 base64url（43 字符）"
      },
      400
    );
  }
  if (!(await getApiKeyForUser(user.id))) {
    return c.json(
      {
        error: "api_key_unavailable",
        message: "旧账号尚未加密保存 Key，请先在账号设置里重新生成一次 API Key"
      },
      409
    );
  }

  const { code, expiresIn } = await createClientAuthCode(user.id, {
    redirectUri,
    codeChallenge
  });
  const target = new URL(redirectUri);
  target.searchParams.set("code", code);
  target.searchParams.set("state", state);
  return c.json({ redirect_url: target.toString(), expires_in: expiresIn });
});

api.get("/users/current", (c) => {
  const user = c.get("user");
  return c.json({
    id: user.id,
    username: user.username,
    email: user.email,
    api_key_prefix: user.api_key_prefix,
    created_at: user.created_at,
    leaderboard: getLeaderboardSettings(user)
  });
});

/** Leaderboard preferences: opt-in (default off) and anonymous display (default on). */
api.post("/users/current/leaderboard", async (c) => {
  const user = c.get("user");
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return c.json({ error: "invalid_body", message: "请求体无效" }, 400);
  }
  const optIn = body.opt_in ?? body.optIn;
  const anonymous = body.anonymous;
  const valid = (v) => v === undefined || typeof v === "boolean";
  if (!valid(optIn) || !valid(anonymous) || (optIn === undefined && anonymous === undefined)) {
    return c.json(
      { error: "invalid_settings", message: "opt_in / anonymous 须为布尔值，且至少提供一项" },
      400
    );
  }
  return c.json({ leaderboard: await setLeaderboardSettings(user.id, { optIn, anonymous }) });
});

/** period=day (default) | week (last 7 days incl. `day`). Only opted-in users appear. */
api.get("/leaderboard", async (c) => {
  const user = c.get("user");
  const period = c.req.query("period") || "day";
  if (period !== "day" && period !== "week") {
    return c.json({ error: "invalid_period", message: "period 须为 day 或 week" }, 400);
  }
  const day = c.req.query("day") || todayISO();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    return c.json({ error: "invalid_day", message: "日期格式须为 YYYY-MM-DD" }, 400);
  }
  const metric = c.req.query("metric") || "keyboard";
  if (metric !== "keyboard" && metric !== "mouse") {
    return c.json({ error: "invalid_metric", message: "metric 须为 keyboard 或 mouse" }, 400);
  }
  const limit = Number(c.req.query("limit") || 50);
  const from = period === "week" ? offsetDay(day, -6) : day;
  const result = await leaderboardFor(
    from,
    day,
    user.id,
    Number.isFinite(limit) ? limit : 50,
    metric
  );
  return c.json({
    period,
    metric,
    ...result,
    leaderboard: getLeaderboardSettings(user)
  });
});

api.get("/users/current/api_key", async (c) => {
  const user = c.get("user");
  const apiKey = await getApiKeyForUser(user.id);
  if (!apiKey) {
    return c.json(
      {
        error: "api_key_unavailable",
        message: "旧账号尚未加密保存 Key，请重新生成一次后再查询"
      },
      404
    );
  }
  return c.json({
    api_key: apiKey,
    api_key_prefix: user.api_key_prefix
  });
});

api.post("/users/current/api_key/rotate", async (c) => {
  const user = c.get("user");
  const apiKey = await rotateApiKey(user.id);
  return c.json({
    api_key: apiKey,
    message: "旧 Key 已失效。新 API Key 全平台通用，之后可随时再次查看。"
  });
});

/** Optional ?device= filter. Empty → aggregate all devices. */
function parseDeviceQuery(c) {
  const raw = c.req.query("device") ?? c.req.query("deviceId");
  if (raw == null || String(raw).trim() === "") return null;
  return normalizeDeviceId(raw);
}

/**
 * Parse the optional heartbeat `mouse` object into flat stats (only provided fields).
 * Returns { stats } (null when absent) or { error } when malformed.
 * Shape: { clicks: {left,right,middle,back,forward,other,double}, scroll: {up,down}, distancePx }
 * `double` is a derived count (left-button double-clicks); not part of clicks.total.
 */
function parseMouse(raw) {
  if (raw == null) return { stats: null };
  if (typeof raw !== "object" || Array.isArray(raw)) return { error: true };

  const stats = {};
  const take = (field, value) => {
    if (value == null) return true;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > Number.MAX_SAFE_INTEGER) return false;
    stats[field] = n;
    return true;
  };

  const clicks = raw.clicks ?? {};
  const scroll = raw.scroll ?? {};
  if (typeof clicks !== "object" || typeof scroll !== "object") return { error: true };

  const ok =
    take("clicksLeft", clicks.left) &&
    take("clicksRight", clicks.right) &&
    take("clicksMiddle", clicks.middle) &&
    take("clicksBack", clicks.back) &&
    take("clicksForward", clicks.forward) &&
    take("clicksOther", clicks.other) &&
    take("clicksDouble", clicks.double ?? raw.doubleClicks ?? raw.double_clicks) &&
    take("scrollUp", scroll.up) &&
    take("scrollDown", scroll.down) &&
    take("distancePx", raw.distancePx ?? raw.distance_px);
  if (!ok) return { error: true };
  return { stats: Object.keys(stats).length > 0 ? stats : null };
}

/** Client pushes absolute daily counts (WakaTime-like heartbeat batch). */
api.post("/heartbeats", async (c) => {
  const user = c.get("user");
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return c.json({ error: "invalid_body", message: "请求体无效" }, 400);
  }

  const day = String(body.day || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    return c.json({ error: "invalid_day", message: "日期格式须为 YYYY-MM-DD" }, 400);
  }

  let deviceId;
  try {
    deviceId = normalizeDeviceId(body.deviceId ?? body.device_id);
  } catch {
    return c.json(
      {
        error: "invalid_device_id",
        message: "deviceId 仅允许字母、数字以及 . _ : -"
      },
      400
    );
  }

  const deviceName = body.deviceName ?? body.device_name ?? null;
  const platform = body.platform ?? null;

  const rawKeys = body.keys;
  if (rawKeys != null && !Array.isArray(rawKeys)) {
    return c.json({ error: "invalid_keys", message: "按键数据格式无效" }, 400);
  }

  const keys = Array.isArray(rawKeys)
    ? rawKeys
        .map((item) => {
          const row = item;
          return {
            keyCode: Number(row.keyCode ?? row.key_code),
            keyName: String(row.keyName ?? row.key_name ?? ""),
            count: Number(row.count)
          };
        })
        .filter((k) => Number.isFinite(k.keyCode) && Number.isFinite(k.count) && k.count >= 0)
    : [];

  const rawCombos = body.combos;
  if (rawCombos != null && !Array.isArray(rawCombos)) {
    return c.json({ error: "invalid_combos", message: "组合键数据格式无效" }, 400);
  }

  const comboItems = Array.isArray(rawCombos)
    ? rawCombos
        .map((item) => {
          const row = item;
          return {
            comboId: String(row.comboId ?? row.combo_id ?? "").trim(),
            comboName: String(row.comboName ?? row.combo_name ?? ""),
            count: Number(row.count)
          };
        })
        .filter((item) => item.comboId && Number.isFinite(item.count) && item.count >= 0)
    : [];

  const mouse = parseMouse(body.mouse);
  if (mouse.error) {
    return c.json({ error: "invalid_mouse", message: "鼠标数据格式无效" }, 400);
  }

  if (keys.length === 0 && comboItems.length === 0 && !mouse.stats) {
    return c.json({ error: "invalid_body", message: "缺少按键、组合键或鼠标数据" }, 400);
  }

  await touchDevice(user.id, deviceId, { deviceName, platform });

  if (keys.length > 0) {
    await upsertDayCounts(user.id, day, keys, deviceId);
  }
  if (comboItems.length > 0) {
    await upsertDayCombos(user.id, day, comboItems, deviceId);
  }
  if (mouse.stats) {
    await upsertDayMouse(user.id, day, mouse.stats, deviceId);
  }
  const summary = await summaryFor(user.id, day, 10, deviceId);
  return c.json({
    ok: true,
    deviceId,
    synced: keys.length,
    synced_combos: comboItems.length,
    synced_mouse: Boolean(mouse.stats),
    summary
  });
});

api.get("/devices", async (c) => {
  const user = c.get("user");
  return c.json(await listDevices(user.id));
});

api.get("/summary", async (c) => {
  const user = c.get("user");
  const day = c.req.query("day") || todayISO();
  const top = Number(c.req.query("top") || 10);
  let deviceId;
  try {
    deviceId = parseDeviceQuery(c);
  } catch {
    return c.json({ error: "invalid_device_id", message: "device 参数无效" }, 400);
  }
  return c.json(
    await summaryFor(user.id, day, Number.isFinite(top) ? top : 10, deviceId)
  );
});

api.get("/combos", async (c) => {
  const user = c.get("user");
  const day = c.req.query("day") || todayISO();
  const top = Number(c.req.query("top") || 20);
  let deviceId;
  try {
    deviceId = parseDeviceQuery(c);
  } catch {
    return c.json({ error: "invalid_device_id", message: "device 参数无效" }, 400);
  }
  return c.json(
    await combosFor(user.id, day, Number.isFinite(top) ? top : 20, deviceId)
  );
});

api.get("/mouse", async (c) => {
  const user = c.get("user");
  const day = c.req.query("day") || todayISO();
  let deviceId;
  try {
    deviceId = parseDeviceQuery(c);
  } catch {
    return c.json({ error: "invalid_device_id", message: "device 参数无效" }, 400);
  }
  return c.json(await mouseFor(user.id, day, deviceId));
});

api.get("/mouse/history", async (c) => {
  const user = c.get("user");
  const to = c.req.query("to") || todayISO();
  const from = c.req.query("from") || offsetDay(to, -29);
  let deviceId;
  try {
    deviceId = parseDeviceQuery(c);
  } catch {
    return c.json({ error: "invalid_device_id", message: "device 参数无效" }, 400);
  }
  return c.json(await mouseHistoryFor(user.id, from, to, deviceId));
});

api.get("/counts", async (c) => {
  const user = c.get("user");
  const day = c.req.query("day") || todayISO();
  let deviceId;
  try {
    deviceId = parseDeviceQuery(c);
  } catch {
    return c.json({ error: "invalid_device_id", message: "device 参数无效" }, 400);
  }
  return c.json(await countsFor(user.id, day, deviceId));
});

api.get("/history", async (c) => {
  const user = c.get("user");
  const to = c.req.query("to") || todayISO();
  const from = c.req.query("from") || offsetDay(to, -29);
  let deviceId;
  try {
    deviceId = parseDeviceQuery(c);
  } catch {
    return c.json({ error: "invalid_device_id", message: "device 参数无效" }, 400);
  }
  return c.json(await historyFor(user.id, from, to, deviceId));
});

api.get("/key/:code/history", async (c) => {
  const user = c.get("user");
  const code = Number(c.req.param("code"));
  if (!Number.isFinite(code)) {
    return c.json({ error: "invalid_key", message: "按键编码无效" }, 400);
  }
  const to = c.req.query("to") || todayISO();
  const from = c.req.query("from") || offsetDay(to, -29);
  let deviceId;
  try {
    deviceId = parseDeviceQuery(c);
  } catch {
    return c.json({ error: "invalid_device_id", message: "device 参数无效" }, 400);
  }
  return c.json(await keyHistoryFor(user.id, code, from, to, deviceId));
});

app.route("/api/v1", api);

await connectDb();

serve({ fetch: app.fetch, port, hostname: "0.0.0.0" }, (info) => {
  console.log(`Tappy backend listening on http://0.0.0.0:${info.port}`);
  console.log(`Health: http://127.0.0.1:${info.port}/api/health`);
});

function todayISO() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function offsetDay(day, days) {
  const [y, m, d] = day.split("-").map(Number);
  const date = new Date(y, m - 1, d);
  date.setDate(date.getDate() + days);
  const yy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}
