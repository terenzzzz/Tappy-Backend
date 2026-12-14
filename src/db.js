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

function toUserRow(doc) {
  return {
    id: doc._id,
    username: doc.username,
    email: doc.email,
    api_key_hash: doc.apiKeyHash,
    api_key_prefix: doc.apiKeyPrefix,
    created_at: doc.createdAt
  };
}

export async function connectDb() {
  if (database) return database;
  client = new MongoClient(uri);
  await client.connect();
  database = client.db(dbName);

  await users().createIndex({ username: 1 }, { unique: true });
  await users().createIndex({ apiKeyHash: 1 }, { unique: true });
  await counts().createIndex({ userId: 1, day: 1, keyCode: 1 }, { unique: true });
  await counts().createIndex({ userId: 1, day: 1 });
  await combos().createIndex({ userId: 1, day: 1, comboId: 1 }, { unique: true });
  await combos().createIndex({ userId: 1, day: 1 });

  console.log(`MongoDB connected: ${uri} / ${dbName}`);
  return database;
}

export async function closeDb() {
  if (client) {
    await client.close();
    client = null;
    database = null;
  }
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

  try {
    await users().insertOne({
      _id: id,
      username,
      email: email ?? null,
      passwordHash,
      apiKeyHash: hashApiKey(apiKey),
      apiKeyPrefix: apiKey.slice(0, 10),
      apiKeyEnc: encryptApiKey(apiKey),
      createdAt: now
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("E11000") || message.includes("duplicate")) {
      throw new Error("USERNAME_TAKEN");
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

export async function loginUser(username, password) {
  const doc = await users().findOne({ username });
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

/** Absolute snapshot for a day. Uses MAX merge for multi-device. */
export async function upsertDayCounts(userId, day, keys) {
  const now = new Date().toISOString();
  const ops = keys
    .filter((item) => Number.isFinite(item.count) && item.count >= 0)
    .map((item) => {
      const count = Math.floor(item.count);
      const keyName = item.keyName || `Key${item.keyCode}`;
      return {
        updateOne: {
          filter: { userId, day, keyCode: item.keyCode },
          update: [
            {
              $set: {
                userId,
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

/** Absolute snapshot for shortcut chords. Uses MAX merge for multi-device. */
export async function upsertDayCombos(userId, day, items) {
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
          filter: { userId, day, comboId },
          update: [
            {
              $set: {
                userId,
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

export async function combosFor(userId, day, top = 20) {
  const rows = await combos()
    .find({ userId, day })
    .sort({ count: -1 })
    .limit(Math.max(1, top))
    .toArray();
  return {
    day,
    total: rows.reduce((sum, row) => sum + row.count, 0),
    combos: rows.map((row) => ({
      comboId: row.comboId,
      comboName: row.comboName,
      count: row.count
    }))
  };
}

export async function summaryFor(userId, day, top = 10) {
  const rows = await counts().find({ userId, day }).toArray();
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  const topRows = [...rows]
    .sort((a, b) => b.count - a.count)
    .slice(0, top)
    .map((row) => ({
      keyCode: row.keyCode,
      keyName: row.keyName,
      count: row.count
    }));
  return { day, total, top: topRows };
}

export async function countsFor(userId, day) {
  const rows = await counts()
    .find({ userId, day })
    .sort({ count: -1 })
    .toArray();
  return {
    day,
    keys: rows.map((row) => ({
      keyCode: row.keyCode,
      keyName: row.keyName,
      count: row.count
    }))
  };
}

export async function historyFor(userId, from, to) {
  const days = await counts()
    .aggregate([
      { $match: { userId, day: { $gte: from, $lte: to } } },
      { $group: { _id: "$day", total: { $sum: "$count" } } },
      { $project: { _id: 0, day: "$_id", total: 1 } },
      { $sort: { day: 1 } }
    ])
    .toArray();
  return { from, to, days };
}

export async function keyHistoryFor(userId, keyCode, from, to) {
  const rows = await counts()
    .find({ userId, keyCode, day: { $gte: from, $lte: to } })
    .sort({ day: 1 })
    .toArray();

  const nameDoc = await counts()
    .find({ userId, keyCode })
    .sort({ updatedAt: -1 })
    .limit(1)
    .next();

  return {
    keyCode,
    keyName: nameDoc?.keyName ?? `Key${keyCode}`,
    from,
    to,
    days: rows.map((row) => ({ day: row.day, count: row.count }))
  };
}
