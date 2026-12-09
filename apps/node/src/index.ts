import { serve } from "@hono/node-server";
import { createApp } from "@recipe-extraction/core";
import { loadConfig, loadDotEnv } from "./config.js";
import { createDependenciesFromConfig } from "./dependencies.js";

loadDotEnv();
const config = loadConfig();
const deps = createDependenciesFromConfig(config);
const app = createApp(deps);

const server = serve(
  {
    fetch: app.fetch,
    port: config.server.port,
    hostname: config.server.host,
  },
  (info) => {
    const cacheStatus = deps.healthInfo.cache?.enabled
      ? `${deps.healthInfo.cache.backend}:${config.cache.dbPath}`
      : "disabled";
    const { text, webpage, video } = config.jobs.concurrency;
    const authStatus = config.auth.enabled
      ? `api-key (${config.auth.apiKeys.length} key${config.auth.apiKeys.length === 1 ? "" : "s"})`
      : "disabled";
    console.log(
      `Recipe Extraction API listening on http://${info.address}:${info.port} ` +
        `(llm=${deps.healthInfo.llmProvider}:${deps.healthInfo.llmModel}, ` +
        `video=${deps.healthInfo.videoProvider ?? "unknown"}, ` +
        `transcription=${deps.healthInfo.transcriptionProvider}, ` +
        `cache=${cacheStatus}, ` +
        `auth=${authStatus}, ` +
        `jobs=${deps.jobQueue.backend}:${config.jobs.dbPath} ` +
        `[text=${text}, webpage=${webpage}, video=${video}, maxQueue=${config.jobs.maxQueueSize}])`,
    );

    if (!config.auth.enabled) {
      const host = config.server.host.toLowerCase();
      const isLoopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
      if (config.auth.apiKeys.length > 0) {
        console.warn(
          "WARNING: AUTH_ENABLED=false overrides configured API_KEYS — /jobs/* endpoints are unauthenticated.",
        );
      } else if (!isLoopback) {
        console.warn(
          `WARNING: Listening on non-loopback host "${config.server.host}" with authentication disabled. Set API_KEYS to protect /jobs/* endpoints.`,
        );
      }
    }
  },
);

let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;

  const forceExitTimer = setTimeout(() => {
    console.error("Graceful shutdown timed out; forcing exit.");
    process.exit(1);
  }, 30_000);
  forceExitTimer.unref();

  const serverClosed = new Promise<void>((resolve) => {
    server.close(() => resolve());
  });

  // Close the job queue & notify open SSE streams immediately so server.close() does not hang.
  const depsClosed = Promise.resolve(deps.close?.()).catch((err) => {
    console.error("Error while closing application dependencies:", err);
  });

  const closeConnectionsTimer = setTimeout(() => {
    if ("closeAllConnections" in server && typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
  }, 2_000);
  closeConnectionsTimer.unref();

  void Promise.all([depsClosed, serverClosed]).finally(() => {
    clearTimeout(closeConnectionsTimer);
    clearTimeout(forceExitTimer);
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
