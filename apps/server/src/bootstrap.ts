import type { Config } from "./config";
import type { Database } from "./db";
import { insertUser } from "./app";
import { log } from "./logger";

/** Creates the initial administrator. Existing accounts are never modified by environment variables. */
export async function ensureAdmin(db: Database, config: Config): Promise<void> {
  const adminCount = await db.users.countDocuments({ role: "admin", disabled: { $ne: true } });
  if (config.adminEmail && config.adminPassword) {
    const existing = await db.users.findOne({ email: config.adminEmail });
    if (!existing) {
      await insertUser(db, config.adminEmail, "Administrator", config.adminPassword, "admin");
      log.info("initial administrator created", { email: config.adminEmail });
      return;
    }
  }
  if (adminCount === 0) {
    throw new Error(
      "Belum ada akun administrator. Isi ADMIN_EMAIL dan ADMIN_PASSWORD (minimal 12 karakter) pada startup pertama."
    );
  }
}
