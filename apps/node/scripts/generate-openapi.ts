import { writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateOpenApiDocument } from "@recipe-extraction/core";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const outputArg = process.argv[2]?.trim();
const targetPath = outputArg ? resolve(process.cwd(), outputArg) : resolve(repoRoot, "openapi.json");

const spec = await generateOpenApiDocument();
await writeFile(targetPath, `${JSON.stringify(spec, null, 2)}\n`, "utf8");
console.log(`Wrote OpenAPI ${spec.openapi} specification to ${targetPath}`);
