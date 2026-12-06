export type Config = {
  nodeEnv: string;
  host: string;
  port: number;
  appUrl: string | null;
  mongodbUri: string;
  mongodbDatabase: string;
  adminEmail: string | null;
  adminPassword: string | null;
  sessionSecret: string;
  allowRegistration: boolean;
  trustProxy: boolean | number | string;
  sessionTtlHours: number;
  maxDocumentBytes: number;
  staticDir: string;
  logLevel: "debug" | "info" | "warn" | "error";
  embedEnabled: boolean;
  embedAllowedOrigins: string[];
  embedTokenSecret: string;
  embedTokenTtlSeconds: number;
  integrationApiKey: string;
  /** Development/test only: allow http:// and private-network webhook destinations. */
  webhookAllowInsecure: boolean;
  webhookTimeoutMs: number;
};

export function parseOrigins(v: string | undefined, errors: string[] = []): string[] {
  const out: string[] = [];
  for (const raw of (v || "").split(",")) {
    const t = raw.trim().replace(/\/+$/, "");
    if (!t) continue;
    try {
      const u = new URL(t);
      if (!["http:", "https:"].includes(u.protocol) || u.origin !== t) throw new Error("bad");
      out.push(u.origin);
    } catch {
      errors.push(`EMBED_ALLOWED_ORIGINS berisi origin tidak valid: "${t}" (format: https://app.example.com tanpa path).`);
    }
  }
  return [...new Set(out)];
}

const PLACEHOLDERS = new Set([
  "",
  "changeme",
  "change-me",
  "password",
  "admin",
  "secret",
]);

function bool(v: string | undefined, def: boolean): boolean {
  if (v === undefined || v === "") return def;
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
}

function parseTrustProxy(v: string | undefined): boolean | number | string {
  if (v === undefined || v === "") return false;
  const l = v.toLowerCase();
  if (["true", "yes", "on"].includes(l)) return true;
  if (["false", "no", "off", "0"].includes(l)) return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v; // e.g. "loopback, 10.0.0.0/8"
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const errors: string[] = [];
  const nodeEnv = env.NODE_ENV || "development";
  const prod = nodeEnv === "production";

  const mongodbUri = env.MONGODB_URI || "";
  if (!mongodbUri) errors.push("MONGODB_URI wajib diisi.");

  const sessionSecret = env.SESSION_SECRET || "";
  if (sessionSecret.length < 32 || PLACEHOLDERS.has(sessionSecret.toLowerCase())) {
    errors.push(
      "SESSION_SECRET wajib diisi minimal 32 karakter acak (contoh: `openssl rand -hex 32`)."
    );
  }

  const adminEmail = env.ADMIN_EMAIL?.trim().toLowerCase() || null;
  const adminPassword = env.ADMIN_PASSWORD || null;
  if (adminPassword !== null) {
    if (adminPassword.length < 12 || PLACEHOLDERS.has(adminPassword.toLowerCase())) {
      errors.push("ADMIN_PASSWORD minimal 12 karakter dan tidak boleh berupa nilai contoh.");
    }
    if (!adminEmail) errors.push("ADMIN_EMAIL wajib diisi bersama ADMIN_PASSWORD.");
  }

  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) errors.push("PORT tidak valid.");

  const appUrl = env.APP_URL ? env.APP_URL.replace(/\/+$/, "") : null;
  if (appUrl && !/^https?:\/\//.test(appUrl)) errors.push("APP_URL harus diawali http:// atau https://");
  if (prod && !appUrl) {
    // Not fatal: same-origin checks fall back to the Host header.
  }

  const logLevel = (env.LOG_LEVEL || "info") as Config["logLevel"];
  if (!["debug", "info", "warn", "error"].includes(logLevel)) errors.push("LOG_LEVEL tidak valid.");

  const embedEnabled = bool(env.EMBED_ENABLED, false);
  const embedAllowedOrigins = parseOrigins(env.EMBED_ALLOWED_ORIGINS, errors);
  const embedTokenSecret = env.EMBED_TOKEN_SECRET || "";
  const embedTokenTtlSeconds = Number(env.EMBED_TOKEN_TTL_SECONDS || 300);
  const integrationApiKey = env.INTEGRATION_API_KEY || "";
  if (embedEnabled) {
    if (embedTokenSecret.length < 32 || PLACEHOLDERS.has(embedTokenSecret.toLowerCase())) {
      errors.push("EMBED_TOKEN_SECRET wajib diisi minimal 32 karakter acak saat EMBED_ENABLED=true.");
    }
    if (!embedAllowedOrigins.length) errors.push("EMBED_ALLOWED_ORIGINS wajib diisi saat EMBED_ENABLED=true.");
    if (prod && embedAllowedOrigins.some((o) => o.startsWith("http://") && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o))) {
      errors.push("EMBED_ALLOWED_ORIGINS di production harus memakai https://.");
    }
    if (!Number.isInteger(embedTokenTtlSeconds) || embedTokenTtlSeconds < 30 || embedTokenTtlSeconds > 3600) {
      errors.push("EMBED_TOKEN_TTL_SECONDS harus 30–3600.");
    }
  }
  if (integrationApiKey && (integrationApiKey.length < 32 || PLACEHOLDERS.has(integrationApiKey.toLowerCase()))) {
    errors.push("INTEGRATION_API_KEY minimal 32 karakter acak (openssl rand -hex 32), atau kosongkan untuk menonaktifkan.");
  }
  const webhookAllowInsecure = bool(env.WEBHOOK_ALLOW_INSECURE, false);
  if (prod && webhookAllowInsecure) errors.push("WEBHOOK_ALLOW_INSECURE tidak boleh aktif di production.");

  if (errors.length) {
    throw new Error("Konfigurasi tidak valid:\n - " + errors.join("\n - "));
  }

  return {
    nodeEnv,
    host: env.HOST || "0.0.0.0",
    port,
    appUrl,
    mongodbUri,
    mongodbDatabase: env.MONGODB_DATABASE || "fortune",
    adminEmail,
    adminPassword,
    sessionSecret,
    allowRegistration: bool(env.ALLOW_REGISTRATION, false),
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    sessionTtlHours: Number(env.SESSION_TTL_HOURS || 24 * 7),
    // MongoDB hard limit is 16 MiB per document; keep headroom for metadata.
    maxDocumentBytes: Number(env.MAX_DOCUMENT_BYTES || 12 * 1024 * 1024),
    staticDir: env.STATIC_DIR || "",
    logLevel,
    embedEnabled,
    embedAllowedOrigins,
    embedTokenSecret,
    embedTokenTtlSeconds,
    integrationApiKey,
    webhookAllowInsecure,
    webhookTimeoutMs: Number(env.WEBHOOK_TIMEOUT_MS || 10000),
  };
}
