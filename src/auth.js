import { findUserByApiKey, findUserBySessionToken } from "./db.js";

function extractCredential(c) {
  const headerKey = c.req.header("x-api-key");
  if (headerKey?.trim()) return headerKey.trim();

  const auth = c.req.header("authorization");
  if (!auth) return null;

  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }

  // WakaTime-compatible: Basic base64(api_key:)
  if (auth.toLowerCase().startsWith("basic ")) {
    try {
      const decoded = Buffer.from(auth.slice(6).trim(), "base64").toString("utf8");
      const key = decoded.split(":")[0]?.trim();
      return key || null;
    } catch {
      return null;
    }
  }

  return null;
}

export async function requireApiKey(c, next) {
  const credential = extractCredential(c);
  if (!credential) {
    return c.json(
      {
        error: "missing_credentials",
        message: "请提供 X-Api-Key 或 Authorization Bearer（API Key / 会话 token）"
      },
      401
    );
  }

  const user = credential.startsWith("tpss_")
    ? await findUserBySessionToken(credential)
    : await findUserByApiKey(credential);

  if (!user) {
    return c.json({ error: "invalid_credentials", message: "API Key 或会话无效" }, 401);
  }
  c.set("user", user);
  c.set("authType", credential.startsWith("tpss_") ? "session" : "api_key");
  await next();
}
