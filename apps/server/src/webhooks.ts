import crypto from "crypto";
import dns from "dns";
import http from "http";
import https from "https";
import net from "net";
import { ObjectId } from "mongodb";
import type { Config } from "./config";
import type { Database, DeliveryAttempt, WebhookDoc } from "./db";
import { badRequest } from "./errors";
import { log } from "./logger";

// ---------- secret encryption at rest (AES-256-GCM, key derived from a server secret) ----------
function key(config: Config): Buffer {
  return crypto.createHash("sha256").update(`webhook-secret:${config.embedTokenSecret || config.sessionSecret}`).digest();
}
export function encryptSecret(config: Config, plain: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key(config), iv);
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return [iv.toString("base64url"), c.getAuthTag().toString("base64url"), enc.toString("base64url")].join(".");
}
export function decryptSecret(config: Config, stored: string): string {
  const [iv, tag, enc] = stored.split(".").map((p) => Buffer.from(p, "base64url"));
  const d = crypto.createDecipheriv("aes-256-gcm", key(config), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString("utf8");
}

// ---------- SSRF protection ----------
export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv6(ip)) {
    const l = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(l);
    if (mapped) return isPrivateAddress(mapped[1]);
    return (
      l === "::" || l === "::1" || l.startsWith("fe8") || l.startsWith("fe9") || l.startsWith("fea") || l.startsWith("feb") ||
      l.startsWith("fc") || l.startsWith("fd") || l.startsWith("ff") || l.startsWith("2001:db8") || l.startsWith("64:ff9b")
    );
  }
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n))) return true;
  const [a, b] = p;
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51) || (a === 203 && b === 0)
  );
}

export function validateDestinationUrl(config: Config, raw: unknown): URL {
  if (typeof raw !== "string" || raw.length > 2000) throw badRequest("URL webhook tidak valid.");
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw badRequest("URL webhook tidak valid.");
  }
  if (u.username || u.password) throw badRequest("URL webhook tidak boleh memuat kredensial.");
  if (u.protocol !== "https:" && !(config.webhookAllowInsecure && u.protocol === "http:")) {
    throw badRequest("URL webhook harus memakai https://.");
  }
  if (!config.webhookAllowInsecure && net.isIP(u.hostname.replace(/^\[|\]$/g, "")) && isPrivateAddress(u.hostname.replace(/^\[|\]$/g, ""))) {
    throw badRequest("Alamat webhook ke jaringan privat tidak diizinkan.");
  }
  if (!config.webhookAllowInsecure && /^(localhost|.*\.local|.*\.internal)$/i.test(u.hostname)) {
    throw badRequest("Host webhook tidak diizinkan.");
  }
  return u;
}

/** Resolve and verify the target address at *delivery* time (defends against DNS rebinding) and pin it. */
async function safeLookup(config: Config, hostname: string): Promise<{ address: string; family: number }> {
  const bare = hostname.replace(/^\[|\]$/g, "");
  const addrs = net.isIP(bare) ? [{ address: bare, family: net.isIP(bare) }] : await dns.promises.lookup(bare, { all: true });
  if (!addrs.length) throw new Error("DNS tidak ditemukan");
  if (!config.webhookAllowInsecure && addrs.some((a) => isPrivateAddress(a.address))) {
    throw new Error("Tujuan webhook me-resolve ke alamat privat (diblokir).");
  }
  return addrs[0];
}

// ---------- signing ----------
export function signWebhook(secret: string, timestamp: number, eventId: string, body: string): string {
  return crypto.createHmac("sha256", secret).update(`${timestamp}.${eventId}.${body}`).digest("hex");
}

/** For receivers (also used by the example host app): constant-time check + replay window. */
export function verifyWebhookSignature(
  secret: string,
  headers: { timestamp: string; eventId: string; signature: string },
  rawBody: string,
  toleranceSec = 300,
  now = Date.now()
): boolean {
  const ts = Number(headers.timestamp);
  if (!Number.isFinite(ts) || Math.abs(now / 1000 - ts) > toleranceSec) return false;
  const expected = Buffer.from(signWebhook(secret, ts, headers.eventId, rawBody));
  const given = Buffer.from(headers.signature.replace(/^v1=/, ""));
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

// ---------- delivery ----------
function post(config: Config, url: URL, headers: Record<string, string>, body: string): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    safeLookup(config, url.hostname)
      .then((addr) => {
        const lib = url.protocol === "https:" ? https : http;
        const req = lib.request(
          {
            protocol: url.protocol,
            hostname: url.hostname.replace(/^\[|\]$/g, ""),
            port: url.port || undefined,
            path: url.pathname + url.search,
            method: "POST",
            headers: { ...headers, "Content-Length": String(Buffer.byteLength(body)) },
            timeout: config.webhookTimeoutMs,
            // pin the verified address; TLS still validates the certificate for the original hostname
            lookup: ((_h: string, _o: unknown, cb: (e: Error | null, a: string, f: number) => void) =>
              cb(null, addr.address, addr.family)) as never,
            servername: net.isIP(url.hostname) ? undefined : url.hostname,
          },
          (res) => {
            res.resume(); // response body is irrelevant and never logged
            res.on("end", () => resolve({ status: res.statusCode || 0 }));
          }
        );
        req.on("timeout", () => req.destroy(new Error("timeout")));
        req.on("error", reject);
        req.end(body);
      })
      .catch(reject);
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type DeliveryResult = { ok: boolean; status?: number; attempts: DeliveryAttempt[]; eventId: string };

export async function deliverWebhook(
  config: Config,
  hook: WebhookDoc,
  exportId: string,
  payload: unknown,
  opts: { maxAttempts?: number; backoffMs?: number } = {}
): Promise<DeliveryResult> {
  const url = validateDestinationUrl(config, hook.url);
  const secret = decryptSecret(config, hook.secretEnc);
  const maxAttempts = opts.maxAttempts ?? 3;
  const eventId = crypto.randomUUID();
  const body = JSON.stringify({ eventId, type: "spreadsheet.export", ...(payload as object) });
  const attempts: DeliveryAttempt[] = [];
  for (let i = 0; i < maxAttempts; i += 1) {
    const ts = Math.floor(Date.now() / 1000);
    const start = Date.now();
    try {
      const { status } = await post(
        config,
        url,
        {
          "Content-Type": "application/json",
          "User-Agent": "FortuneSheet-Webhook/1",
          "X-FortuneSheet-Event-Id": eventId,
          "X-FortuneSheet-Timestamp": String(ts),
          "X-FortuneSheet-Signature": `v1=${signWebhook(secret, ts, eventId, body)}`,
          "Idempotency-Key": exportId,
        },
        body
      );
      attempts.push({ at: new Date(), status, ms: Date.now() - start });
      if (status >= 200 && status < 300) return { ok: true, status, attempts, eventId };
      // 4xx (except 408/429) is a permanent rejection: retrying will not help
      if (status < 500 && status !== 408 && status !== 429) return { ok: false, status, attempts, eventId };
    } catch (e) {
      attempts.push({ at: new Date(), error: (e as Error).message.slice(0, 200), ms: Date.now() - start });
    }
    if (i < maxAttempts - 1) await sleep((opts.backoffMs ?? 500) * 2 ** i);
  }
  log.warn("webhook delivery failed", { webhook: hook.name, exportId });
  return { ok: false, status: attempts[attempts.length - 1]?.status, attempts, eventId };
}

export function publicWebhook(w: WebhookDoc) {
  return { id: w._id.toHexString(), name: w.name, url: w.url, enabled: w.enabled, createdAt: w.createdAt, updatedAt: w.updatedAt };
}

export async function findWebhook(db: Database, id: string): Promise<WebhookDoc | null> {
  if (!/^[a-f0-9]{24}$/i.test(id)) return null;
  return db.webhooks.findOne({ _id: new ObjectId(id) });
}
