import http from "http";
import path from "path";
import { loadConfig } from "./config";
import { connectDb } from "./db";
import { createApp } from "./app";
import { ensureAdmin } from "./bootstrap";
import { Hub } from "./hub";
import { errFields, log, setLogLevel } from "./logger";

async function main() {
  const config = loadConfig();
  setLogLevel(config.logLevel);
  if (!config.staticDir) config.staticDir = path.resolve(__dirname, "../../web/dist");

  const db = await connectDb(config);
  await ensureAdmin(db, config);

  const hubRef: { hub?: import("./hub").Hub } = {};
  const app = createApp(db, config, hubRef);
  const server = http.createServer(app);
  const hub = new Hub(db, config);
  hubRef.hub = hub;
  hub.attach(server);

  server.listen(config.port, config.host, () => {
    log.info("server listening", { host: config.host, port: config.port, env: config.nodeEnv });
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info("shutting down", { signal });
    const force = setTimeout(() => {
      log.error("forced exit after timeout");
      process.exit(1);
    }, 10000);
    force.unref();
    try {
      await hub.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      });
      await db.close();
      log.info("shutdown complete");
      process.exit(0);
    } catch (e) {
      log.error("shutdown error", errFields(e));
      process.exit(1);
    }
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

process.on("unhandledRejection", (e) => log.error("unhandledRejection", errFields(e)));

main().catch((e) => {
  log.error("fatal: failed to start", { err: (e as Error).message });
  process.exit(1);
});
