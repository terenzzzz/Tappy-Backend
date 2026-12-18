import "./env.js";
import { MongoClient } from "mongodb";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual
} from "node:crypto";
import bcrypt from "bcryptjs";

const uri = process.env.MONGODB_URI || "mongodb://127.0.0.1:27017";
const dbName = process.env.MONGODB_DB || "tappy";
const jwtSecret =
  process.env.JWT_SECRET || "tappy-dev-secret-change-me-in-production";
const tokenTtlMs = Number(process.env.JWT_TTL_MS || 30 * 24 * 60 * 60 * 1000);

let client = null;
let database = null;

function users() {
  if (!database) throw new Error("Database not connected");
  return database.collection("users");
}

function counts() {
  if (!database) throw new Error("Database not connected");
  return database.collection("daily_key_counts");
}

function combos() {
  if (!database) throw new Error("Database not connected");
  return database.collection("daily_combo_counts");
}

function mouseStats() {
  if (!database) throw new Error("Database not connected");
  return database.collection("daily_mouse_stats");
}

function clientAuthCodes() {
  if (!database) throw new Error("Database not connected");
  return database.collection("client_auth_codes");
}

function devices() {
  if (!database) throw new Error("Database not connected");
  return database.collection("devices");
}

/** Fallback device id for legacy clients / migrated rows. */
export const DEFAULT_DEVICE_ID = "default";

export function normalizeDeviceId(raw) {
  const value = String(raw ?? "")
    .trim()
    .slice(0, 128);
  if (!value) return DEFAULT_DEVICE_ID;
  if (!/^[a-zA-Z0-9._:-]+$/.test(value)) {
    throw new Error("INVALID_DEVICE_ID");
  }
  return value;
}

async function ensureIndexes() {
  await users().createIndex({ username: 1 }, { unique: true });
  await users().createIndex({ apiKeyHash: 1 }, { unique: true });

  // One account per email (case-insensitive). Legacy rows are backfilled; if the
  // legacy data already contains duplicate emails, the index is skipped with a warning.
  await users().updateMany(
    { email: { $type: "string" }, emailLower: { $exists: false } },
    [{ $set: { emailLower: { $toLower: { $trim: { input: "$email" } } } } }]
  );
  try {
    await users().createIndex(
      { emailLower: 1 },
      { unique: true, partialFilterExpression: { emailLower: { $type: "string" } } }
    );
  } catch (err) {
    console.warn(
      "Could not create unique email index (duplicate legacy emails?):",
      err instanceof Error ? err.message : err
    );
  }

  // Migrate pre-device rows so the new unique index can be created.
  await counts().updateMany(
    { deviceId: { $exists: false } },
    { $set: { deviceId: DEFAULT_DEVICE_ID } }
  );
  await combos().updateMany(
    { deviceId: { $exists: false } },
    { $set: { deviceId: DEFAULT_DEVICE_ID } }
  );

  for (const name of ["userId_1_day_1_keyCode_1", "userId_1_day_1_comboId_1"]) {
    try {
      if (name.includes("keyCode")) await counts().dropIndex(name);
      else await combos().dropIndex(name);
    } catch {
      // Index may already be gone on fresh installs / restarts.
    }
  }

  await counts().createIndex(
    { userId: 1, deviceId: 1, day: 1, keyCode: 1 },
    { unique: true }
  );
  await counts().createIndex({ userId: 1, day: 1 });
  await counts().createIndex({ userId: 1, deviceId: 1, day: 1 });
  await combos().createIndex(
    { userId: 1, deviceId: 1, day: 1, comboId: 1 },
    { unique: true }
  );
  await combos().createIndex({ userId: 1, day: 1 });
  await combos().createIndex({ userId: 1, deviceId: 1, day: 1 });
  await mouseStats().createIndex({ userId: 1, deviceId: 1, day: 1 }, { unique: true });
  await mouseStats().createIndex({ userId: 1, day: 1 });
  await devices().createIndex({ userId: 1, deviceId: 1 }, { unique: true });
  await devices().createIndex({ userId: 1, lastSeenAt: -1 });
  // One-time desktop-client login codes expire on their own.
  await clientAuthCodes().createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await users().createIndex(
    { leaderboardOptIn: 1 },
    { partialFilterExpression: { leaderboardOptIn: true } }
  );
}

function toUserRow(doc) {
  return {
    id: doc._id,
    username: doc.username,
    email: doc.email,
    api_key_hash: doc.apiKeyHash,
    api_key_prefix: doc.apiKeyPrefix,
    created_at: doc.createdAt,
    // Leaderboard is strictly opt-in; anonymous defaults to on.
    leaderboard_opt_in: doc.leaderboardOptIn === true,
    leaderboard_anonymous: doc.leaderboardAnonymous !== false
  };
}

export async function connectDb() {
  if (database) return database;
  client = new MongoClient(uri);
  await client.connect();
  database = client.db(dbName);

  await ensureIndexes();

  const safeUri = uri.replace(/\/\/([^:/@]+):([^@]+)@/, "//$1:***@");
  console.log(`MongoDB connected: ${safeUri} / ${dbName}`);
  return database;
}

export async function closeDb() {
  if (client) {
    await client.close();
    client = null;
    database = null;
  }
}

/** Ping MongoDB for health checks. Returns latency in ms or throws. */
export async function pingDb() {
  if (!database) throw new Error("Database not connected");
  const started = Date.now();
  await database.command({ ping: 1 });
  return Date.now() - started;
}

export function hashApiKey(apiKey) {
  return createHash("sha256").update(apiKey).digest("hex");
}

export function generateApiKey() {
  return `tp_${randomBytes(24).toString("base64url")}`;
}

function apiKeyEncryptionKey() {
  return createHash("sha256").update(`tappy-api-key-enc:${jwtSecret}`).digest();
}

export function encryptApiKey(apiKey) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", apiKeyEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(apiKey, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    iv.toString("base64url"),
    tag.toString("base64url"),
    encrypted.toString("base64url")
  ].join(".");
}

export function decryptApiKey(payload) {
  try {
    const [ivB64, tagB64, dataB64] = payload.split(".");
    if (!ivB64 || !tagB64 || !dataB64) return null;
    const decipher = createDecipheriv(
      "aes-256-gcm",
      apiKeyEncryptionKey(),
      Buffer.from(ivB64, "base64url")
    );
    decipher.setAuthTag(Buffer.from(tagB64, "base64url"));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(dataB64, "base64url")),
      decipher.final()
    ]);
    return plain.toString("utf8");
  } catch {
    return null;
  }
}

export function signSessionToken(userId) {
  const payload = Buffer.from(
    JSON.stringify({ sub: userId, exp: Date.now() + tokenTtlMs }),
    "utf8"
  ).toString("base64url");
  const sig = createHmac("sha256", jwtSecret).update(payload).digest("base64url");
  return `tpss_${payload}.${sig}`;
}

export async function findUserBySessionToken(token) {
  if (!token.startsWith("tpss_")) return undefined;
  const raw = token.slice("tpss_".length);
  const [payload, sig] = raw.split(".");
  if (!payload || !sig) return undefined;

  const expected = createHmac("sha256", jwtSecret).update(payload).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined;

  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data.sub || !data.exp || Date.now() > data.exp) return undefined;
    const doc = await users().findOne({ _id: data.sub });
    return doc ? toUserRow(doc) : undefined;
  } catch {
    return undefined;
  }
}

async function hashPassword(password) {
  return bcrypt.hash(password, 10);
}

async function verifyPassword(password, passwordHash) {
  return bcrypt.compare(password, passwordHash);
}

export async function createUser(username, password, email) {
  const id = randomBytes(12).toString("hex");
  const apiKey = generateApiKey();
  const now = new Date().toISOString();
  const passwordHash = await hashPassword(password);
  const emailLower = email ? String(email).trim().toLowerCase() : null;

  if (emailLower && (await users().findOne({ emailLower }, { projection: { _id: 1 } }))) {
    throw new Error("EMAIL_TAKEN");
  }

  try {
    await users().insertOne({
      _id: id,
      username,
      email: email ?? null,
      ...(emailLower ? { emailLower } : {}),
      passwordHash,
      apiKeyHash: hashApiKey(apiKey),
      apiKeyPrefix: apiKey.slice(0, 10),
      apiKeyEnc: encryptApiKey(apiKey),
      createdAt: now
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("E11000") || message.includes("duplicate")) {
      throw new Error(message.includes("emailLower") ? "EMAIL_TAKEN" : "USERNAME_TAKEN");
    }
    throw err;
  }

  return {
    id,
    username,
    email: email ?? null,
    apiKey,
    token: signSessionToken(id),
    createdAt: now
  };
}

/** `account` is a username or (if it contains "@") an email address. */
export async function loginUser(account, password) {
  const doc = account.includes("@")
    ? await users().findOne({ emailLower: account.toLowerCase() })
    : await users().findOne({ username: account });
  if (!doc) return null;
  const ok = await verifyPassword(password, doc.passwordHash);
  if (!ok) return null;

  return {
    id: doc._id,
    username: doc.username,
    email: doc.email,
    apiKeyPrefix: doc.apiKeyPrefix,
    token: signSessionToken(doc._id),
    createdAt: doc.createdAt
  };
}

export async function findUserByApiKey(apiKey) {
  const doc = await users().findOne({ apiKeyHash: hashApiKey(apiKey) });
  return doc ? toUserRow(doc) : undefined;
}

export async function rotateApiKey(userId) {
  const apiKey = generateApiKey();
  await users().updateOne(
    { _id: userId },
    {
      $set: {
        apiKeyHash: hashApiKey(apiKey),
        apiKeyPrefix: apiKey.slice(0, 10),
        apiKeyEnc: encryptApiKey(apiKey)
      }
    }
  );
  return apiKey;
}

/** Reveal the current API key for an authenticated user. */
export async function getApiKeyForUser(userId) {
  const doc = await users().findOne({ _id: userId });
  if (!doc?.apiKeyEnc) return null;
  return decryptApiKey(doc.apiKeyEnc);
}

function deviceMatch(deviceId) {
  return deviceId ? { deviceId } : {};
}

/** Upsert device metadata seen on heartbeat. */
export async function touchDevice(userId, deviceId, meta = {}) {
  const now = new Date().toISOString();
  const deviceName =
    meta.deviceName != null && String(meta.deviceName).trim()
      ? String(meta.deviceName).trim().slice(0, 128)
      : null;
  const platform =
    meta.platform != null && String(meta.platform).trim()
      ? String(meta.platform).trim().slice(0, 64)
      : null;

  const $set = { userId, deviceId, lastSeenAt: now };
  if (deviceName) $set.deviceName = deviceName;
  if (platform) $set.platform = platform;

  await devices().updateOne(
    { userId, deviceId },
    {
      $set,
      $setOnInsert: { createdAt: now }
    },
    { upsert: true }
  );
}

export async function listDevices(userId) {
  const rows = await devices()
    .find({ userId })
    .sort({ lastSeenAt: -1 })
    .toArray();

  const byId = new Map(
    rows.map((row) => [
      row.deviceId,
      {
        deviceId: row.deviceId,
        deviceName:
          row.deviceName ||
          (row.deviceId === DEFAULT_DEVICE_ID ? "未知设备" : null),
        platform: row.platform || null,
        lastSeenAt: row.lastSeenAt || null,
        createdAt: row.createdAt || null
      }
    ])
  );

  // Include device ids that only exist in count rows (e.g. migrated "default").
  const seen = await counts()
    .aggregate([
      { $match: { userId } },
      {
        $group: {
          _id: "$deviceId",
          lastSeenAt: { $max: "$updatedAt" }
        }
      }
    ])
    .toArray();

  for (const row of seen) {
    const id = row._id || DEFAULT_DEVICE_ID;
    if (byId.has(id)) continue;
    byId.set(id, {
      deviceId: id,
      deviceName: id === DEFAULT_DEVICE_ID ? "未知设备" : null,
      platform: null,
      lastSeenAt: row.lastSeenAt || null,
      createdAt: null
    });
  }

  const list = [...byId.values()].sort((a, b) => {
    const at = a.lastSeenAt || "";
    const bt = b.lastSeenAt || "";
    return bt.localeCompare(at);
  });

  return { devices: list };
}

/** Absolute snapshot for one device/day. Uses MAX within that device. */
export async function upsertDayCounts(userId, day, keys, deviceId = DEFAULT_DEVICE_ID) {
  const now = new Date().toISOString();
  const ops = keys
    .filter((item) => Number.isFinite(item.count) && item.count >= 0)
    .map((item) => {
      const count = Math.floor(item.count);
      const keyName = item.keyName || `Key${item.keyCode}`;
      return {
        updateOne: {
          filter: { userId, deviceId, day, keyCode: item.keyCode },
          update: [
            {
              $set: {
                userId,
                deviceId,
                day,
                keyCode: item.keyCode,
                keyName,
                updatedAt: now,
                count: {
                  $max: [{ $ifNull: ["$count", 0] }, count]
                }
              }
            }
          ],
          upsert: true
        }
      };
    });

  if (ops.length === 0) return;
  await counts().bulkWrite(ops, { ordered: false });
}

/** Absolute snapshot for shortcut chords on one device/day. */
export async function upsertDayCombos(userId, day, items, deviceId = DEFAULT_DEVICE_ID) {
  const now = new Date().toISOString();
  const ops = items
    .filter(
      (item) =>
        item.comboId &&
        Number.isFinite(item.count) &&
        item.count >= 0
    )
    .map((item) => {
      const count = Math.floor(item.count);
      const comboId = String(item.comboId);
      const comboName = item.comboName || comboId;
      return {
        updateOne: {
          filter: { userId, deviceId, day, comboId },
          update: [
            {
              $set: {
                userId,
                deviceId,
                day,
                comboId,
                comboName,
                updatedAt: now,
                count: {
                  $max: [{ $ifNull: ["$count", 0] }, count]
                }
              }
            }
          ],
          upsert: true
        }
      };
    });

  if (ops.length === 0) return;
  await combos().bulkWrite(ops, { ordered: false });
}

/** Numeric fields stored per device/day in `daily_mouse_stats`. */
const MOUSE_FIELDS = [
  "clicksLeft",
  "clicksRight",
  "clicksMiddle",
  "clicksBack",
  "clicksForward",
  "clicksOther",
  "clicksDouble",
  "scrollUp",
  "scrollDown",
  "distancePx"
];

/**
 * Absolute snapshot of mouse totals for one device/day. Only fields present in
 * `stats` are touched; each uses MAX so a stale/lower snapshot never rolls back.
 */
export async function upsertDayMouse(userId, day, stats, deviceId = DEFAULT_DEVICE_ID) {
  const now = new Date().toISOString();
  const $set = { userId, deviceId, day, updatedAt: now };
  for (const field of MOUSE_FIELDS) {
    if (stats[field] == null) continue;
    const value = Math.floor(stats[field]);
    $set[field] = { $max: [{ $ifNull: [`$${field}`, 0] }, value] };
  }
  await mouseStats().updateOne({ userId, deviceId, day }, [{ $set }], { upsert: true });
}

function mouseTotals(row = {}) {
  const n = (v) => Number(v) || 0;
  const left = n(row.clicksLeft);
  const right = n(row.clicksRight);
  const middle = n(row.clicksMiddle);
  const back = n(row.clicksBack);
  const forward = n(row.clicksForward);
  const other = n(row.clicksOther);
  const dbl = n(row.clicksDouble);
  const up = n(row.scrollUp);
  const down = n(row.scrollDown);
  return {
    clicks: {
      left,
      right,
      middle,
      back,
      forward,
      other,
      // Derived: each double-click is already two left clicks; keep it out of `total`.
      double: dbl,
      total: left + right + middle + back + forward + other
    },
    scroll: { up, down, total: up + down },
    distancePx: n(row.distancePx)
  };
}

const MOUSE_SUM_GROUP = Object.fromEntries(
  MOUSE_FIELDS.map((field) => [field, { $sum: `$${field}` }])
);

/** Mouse totals for one day, summed over devices (or one device), plus per-device split. */
export async function mouseFor(userId, day, deviceId = null) {
  const byDeviceRows = await mouseStats()
    .aggregate([
      { $match: { userId, day } },
      { $group: { _id: "$deviceId", ...MOUSE_SUM_GROUP } }
    ])
    .toArray();

  const byDevice = byDeviceRows
    .map((row) => ({ deviceId: row._id || DEFAULT_DEVICE_ID, ...mouseTotals(row) }))
    .sort((a, b) => b.clicks.total - a.clicks.total || (a.deviceId < b.deviceId ? -1 : 1));

  const selected = deviceId
    ? byDeviceRows.filter((row) => (row._id || DEFAULT_DEVICE_ID) === deviceId)
    : byDeviceRows;
  const sum = {};
  for (const field of MOUSE_FIELDS) {
    sum[field] = selected.reduce((acc, row) => acc + (Number(row[field]) || 0), 0);
  }

  return {
    day,
    deviceId: deviceId || null,
    ...mouseTotals(sum),
    byDevice: byDevice.map((row) => ({
      deviceId: row.deviceId,
      clicks: row.clicks.total,
      scroll: row.scroll.total,
      distancePx: row.distancePx
    }))
  };
}

export async function mouseHistoryFor(userId, from, to, deviceId = null) {
  const rows = await mouseStats()
    .aggregate([
      {
        $match: {
          userId,
          day: { $gte: from, $lte: to },
          ...deviceMatch(deviceId)
        }
      },
      { $group: { _id: "$day", ...MOUSE_SUM_GROUP } },
      { $sort: { _id: 1 } }
    ])
    .toArray();

  return {
    from,
    to,
    deviceId: deviceId || null,
    days: rows.map((row) => {
      const t = mouseTotals(row);
      return {
        day: row._id,
        clicks: t.clicks.total,
        clicksLeft: t.clicks.left,
        clicksRight: t.clicks.right,
        clicksMiddle: t.clicks.middle,
        clicksBack: t.clicks.back,
        clicksForward: t.clicks.forward,
        clicksOther: t.clicks.other,
        clicksDouble: t.clicks.double,
        scroll: t.scroll.total,
        scrollUp: t.scroll.up,
        scrollDown: t.scroll.down,
        distancePx: t.distancePx
      };
    })
  };
}

export async function combosFor(userId, day, top = 20, deviceId = null) {
  const rows = await combos()
    .aggregate([
      { $match: { userId, day, ...deviceMatch(deviceId) } },
      {
        $group: {
          _id: "$comboId",
          comboName: { $last: "$comboName" },
          count: { $sum: "$count" }
        }
      },
      { $sort: { count: -1, _id: 1 } },
      { $limit: Math.max(1, top) },
      {
        $project: {
          _id: 0,
          comboId: "$_id",
          comboName: 1,
          count: 1
        }
      }
    ])
    .toArray();
  return {
    day,
    deviceId: deviceId || null,
    total: rows.reduce((sum, row) => sum + row.count, 0),
    combos: rows
  };
}

export async function summaryFor(userId, day, top = 10, deviceId = null) {
  const [rows, byDeviceRows] = await Promise.all([
    counts()
      .aggregate([
        { $match: { userId, day, ...deviceMatch(deviceId) } },
        {
          $group: {
            _id: "$keyCode",
            keyName: { $last: "$keyName" },
            count: { $sum: "$count" }
          }
        },
        { $sort: { count: -1, _id: 1 } },
        {
          $project: {
            _id: 0,
            keyCode: "$_id",
            keyName: 1,
            count: 1
          }
        }
      ])
      .toArray(),
    counts()
      .aggregate([
        { $match: { userId, day } },
        {
          $group: {
            _id: "$deviceId",
            total: { $sum: "$count" }
          }
        },
        { $sort: { total: -1, _id: 1 } }
      ])
      .toArray()
  ]);
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  return {
    day,
    deviceId: deviceId || null,
    total,
    top: rows.slice(0, Math.max(1, top)),
    byDevice: byDeviceRows.map((row) => ({
      deviceId: row._id || DEFAULT_DEVICE_ID,
      total: row.total
    }))
  };
}

export async function countsFor(userId, day, deviceId = null) {
  const rows = await counts()
    .aggregate([
      { $match: { userId, day, ...deviceMatch(deviceId) } },
      {
        $group: {
          _id: "$keyCode",
          keyName: { $last: "$keyName" },
          count: { $sum: "$count" }
        }
      },
      { $sort: { count: -1, _id: 1 } },
      {
        $project: {
          _id: 0,
          keyCode: "$_id",
          keyName: 1,
          count: 1
        }
      }
    ])
    .toArray();
  return {
    day,
    deviceId: deviceId || null,
    keys: rows
  };
}

export async function historyFor(userId, from, to, deviceId = null) {
  const days = await counts()
    .aggregate([
      {
        $match: {
          userId,
          day: { $gte: from, $lte: to },
          ...deviceMatch(deviceId)
        }
      },
      { $group: { _id: "$day", total: { $sum: "$count" } } },
      { $project: { _id: 0, day: "$_id", total: 1 } },
      { $sort: { day: 1 } }
    ])
    .toArray();
  return { from, to, deviceId: deviceId || null, days };
}

const CLIENT_AUTH_TTL_MS = 60 * 1000;

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

/** Only loopback http redirects are allowed (RFC 8252 native-app flow). */
export function isLoopbackRedirect(raw) {
  try {
    const url = new URL(String(raw));
    return (
      url.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
      !url.username &&
      !url.password &&
      !url.hash
    );
  } catch {
    return false;
  }
}

/** Create a one-time code (60 s) bound to the redirect URI and PKCE challenge. */
export async function createClientAuthCode(userId, { redirectUri, codeChallenge }) {
  const code = randomBytes(32).toString("base64url");
  const now = Date.now();
  await clientAuthCodes().insertOne({
    _id: sha256Hex(code),
    userId,
    redirectUri,
    codeChallenge,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + CLIENT_AUTH_TTL_MS)
  });
  return { code, expiresIn: CLIENT_AUTH_TTL_MS / 1000 };
}

/**
 * Exchange a code for the account API key. The code is consumed on every attempt
 * (success or failure), so it can never be brute-forced or replayed.
 * Returns { apiKey, username } or { error }.
 */
export async function exchangeClientAuthCode({ code, codeVerifier, redirectUri }) {
  const doc = await clientAuthCodes().findOneAndDelete({ _id: sha256Hex(String(code)) });
  if (!doc || doc.expiresAt.getTime() < Date.now()) return { error: "invalid_code" };
  if (doc.redirectUri !== redirectUri) return { error: "redirect_uri_mismatch" };

  const expected = createHash("sha256")
    .update(String(codeVerifier))
    .digest("base64url");
  const a = Buffer.from(expected);
  const b = Buffer.from(doc.codeChallenge);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { error: "invalid_verifier" };
  }

  const user = await users().findOne({ _id: doc.userId });
  const apiKey = user ? await getApiKeyForUser(user._id) : null;
  if (!user || !apiKey) return { error: "api_key_unavailable" };
  return { apiKey, username: user.username, email: user.email ?? null };
}

export function getLeaderboardSettings(user) {
  return {
    opt_in: Boolean(user.leaderboard_opt_in),
    anonymous: user.leaderboard_anonymous !== false
  };
}

/** Update leaderboard preferences. Only provided (boolean) fields are changed. */
export async function setLeaderboardSettings(userId, { optIn, anonymous } = {}) {
  const $set = {};
  if (typeof optIn === "boolean") $set.leaderboardOptIn = optIn;
  if (typeof anonymous === "boolean") $set.leaderboardAnonymous = anonymous;
  if (Object.keys($set).length > 0) {
    await users().updateOne({ _id: userId }, { $set });
  }
  const doc = await users().findOne({ _id: userId });
  return {
    opt_in: doc?.leaderboardOptIn === true,
    anonymous: doc?.leaderboardAnonymous !== false
  };
}

/** Stable, non-reversible alias for anonymous users, e.g. "匿名用户 #A3F9". */
function anonymousAlias(userId) {
  const tag = createHmac("sha256", jwtSecret)
    .update(`leaderboard-alias:${userId}`)
    .digest("hex")
    .slice(0, 4)
    .toUpperCase();
  return `匿名用户 #${tag}`;
}

/**
 * Keystroke (metric "keyboard") or mouse click (metric "mouse") totals over [from, to]
 * across opted-in users only.
 * Never exposes user ids; anonymous users get a stable alias instead of their username.
 */
export async function leaderboardFor(from, to, meId, limit = 50, metric = "keyboard") {
  const participants = await users()
    .find(
      { leaderboardOptIn: true },
      { projection: { _id: 1, username: 1, leaderboardAnonymous: 1 } }
    )
    .toArray();

  const empty = { from, to, participants: 0, entries: [], me: null };
  if (participants.length === 0) return empty;

  const match = {
    userId: { $in: participants.map((p) => p._id) },
    day: { $gte: from, $lte: to }
  };
  const totalExpr =
    metric === "mouse"
      ? {
          $add: [
            { $ifNull: ["$clicksLeft", 0] },
            { $ifNull: ["$clicksRight", 0] },
            { $ifNull: ["$clicksMiddle", 0] },
            { $ifNull: ["$clicksBack", 0] },
            { $ifNull: ["$clicksForward", 0] },
            { $ifNull: ["$clicksOther", 0] }
          ]
        }
      : "$count";
  const source = metric === "mouse" ? mouseStats() : counts();
  const totals = await source
    .aggregate([
      { $match: match },
      { $group: { _id: "$userId", total: { $sum: totalExpr } } },
      { $match: { total: { $gt: 0 } } }
    ])
    .toArray();

  const byId = new Map(participants.map((p) => [p._id, p]));
  const ranked = totals
    .map((row) => ({ userId: row._id, total: row.total }))
    .sort((a, b) => b.total - a.total || (a.userId < b.userId ? -1 : 1));

  // Standard competition ranking: equal totals share a rank (1, 2, 2, 4).
  let lastTotal = null;
  let lastRank = 0;
  const rows = ranked.map((row, index) => {
    const rank = row.total === lastTotal ? lastRank : index + 1;
    lastTotal = row.total;
    lastRank = rank;
    const p = byId.get(row.userId);
    const anonymous = p.leaderboardAnonymous !== false;
    return {
      rank,
      name: anonymous ? anonymousAlias(row.userId) : p.username,
      anonymous,
      total: row.total,
      isMe: row.userId === meId
    };
  });

  const cap = Math.max(1, Math.min(100, Math.floor(limit) || 50));
  return {
    from,
    to,
    participants: rows.length,
    entries: rows.slice(0, cap),
    me: rows.find((r) => r.isMe) || null
  };
}

export async function keyHistoryFor(userId, keyCode, from, to, deviceId = null) {
  const rows = await counts()
    .aggregate([
      {
        $match: {
          userId,
          keyCode,
          day: { $gte: from, $lte: to },
          ...deviceMatch(deviceId)
        }
      },
      { $group: { _id: "$day", count: { $sum: "$count" } } },
      { $project: { _id: 0, day: "$_id", count: 1 } },
      { $sort: { day: 1 } }
    ])
    .toArray();

  const nameDoc = await counts()
    .find({ userId, keyCode, ...deviceMatch(deviceId) })
    .sort({ updatedAt: -1 })
    .limit(1)
    .next();

  return {
    keyCode,
    keyName: nameDoc?.keyName ?? `Key${keyCode}`,
    from,
    to,
    deviceId: deviceId || null,
    days: rows
  };
}
