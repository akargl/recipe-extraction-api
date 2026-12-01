import { createWriteStream, existsSync } from "node:fs";
import { mkdir, rename, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const DEFAULT_MODEL = "large-v3-turbo-q5_0";
const modelArg = process.argv[2]?.trim() || DEFAULT_MODEL;
const fileName = modelArg.startsWith("ggml-") ? modelArg : `ggml-${modelArg}.bin`;
const finalName = fileName.endsWith(".bin") ? fileName : `${fileName}.bin`;

const modelsDir = resolve(process.cwd(), "models");
const targetPath = resolve(modelsDir, finalName);
const tempPath = `${targetPath}.download`;
const url = `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${finalName}`;

if (existsSync(targetPath)) {
  console.log(`Model already exists at ${targetPath}`);
  process.exit(0);
}

await mkdir(modelsDir, { recursive: true });
console.log(`Downloading ${finalName} from ${url} ...`);

const response = await fetch(url, { redirect: "follow" });
if (!response.ok || !response.body) {
  console.error(`Failed to download model (HTTP ${response.status} ${response.statusText})`);
  process.exit(1);
}

const totalBytes = Number(response.headers.get("content-length") ?? "0");
let downloaded = 0;
let lastPrintedPct = -1;

const bodyStream = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
bodyStream.on("data", (chunk: Buffer) => {
  downloaded += chunk.length;
  if (totalBytes > 0) {
    const pct = Math.floor((downloaded / totalBytes) * 100);
    if (pct >= lastPrintedPct + 10) {
      lastPrintedPct = pct;
      const mb = (downloaded / (1024 * 1024)).toFixed(1);
      const totalMb = (totalBytes / (1024 * 1024)).toFixed(1);
      console.log(`  ${pct}% (${mb} / ${totalMb} MB)`);
    }
  }
});

try {
  await pipeline(bodyStream, createWriteStream(tempPath));
  await rename(tempPath, targetPath);
  console.log(`Saved Whisper model to ${targetPath}`);
} catch (err) {
  await unlink(tempPath).catch(() => undefined);
  throw err;
}
