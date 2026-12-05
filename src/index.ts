import { serve } from "@hono/node-server";
import { createApp, createDependenciesFromConfig } from "./app.js";
import { loadConfig, loadDotEnv } from "./config.js";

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
    console.log(
      `Recipe Extraction API listening on http://${info.address}:${info.port} ` +
        `(llm=${deps.healthInfo.llmProvider}:${deps.healthInfo.llmModel}, ` +
        `transcription=${deps.healthInfo.transcriptionProvider}, ` +
        `cache=${cacheStatus})`,
    );
  },
);

let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close(() => {
    void Promise.resolve(deps.close?.()).finally(() => {
      process.exit(0);
    });
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
