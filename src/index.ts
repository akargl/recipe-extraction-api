import { serve } from "@hono/node-server";
import { createApp, createDependenciesFromConfig } from "./app.js";
import { loadConfig, loadDotEnv } from "./config.js";

loadDotEnv();
const config = loadConfig();
const deps = createDependenciesFromConfig(config);
const app = createApp(deps);

serve(
  {
    fetch: app.fetch,
    port: config.server.port,
    hostname: config.server.host,
  },
  (info) => {
    console.log(
      `Recipe Extraction API listening on http://${info.address}:${info.port} ` +
        `(llm=${deps.healthInfo.llmProvider}:${deps.healthInfo.llmModel}, ` +
        `transcription=${deps.healthInfo.transcriptionProvider})`,
    );
  },
);
