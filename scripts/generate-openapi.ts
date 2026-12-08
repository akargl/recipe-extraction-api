import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { generateOpenApiDocument } from "../src/app.js";

const outputArg = process.argv[2]?.trim() || "openapi.json";
const targetPath = resolve(process.cwd(), outputArg);

const spec = await generateOpenApiDocument();
await writeFile(targetPath, `${JSON.stringify(spec, null, 2)}\n`, "utf8");
console.log(`Wrote OpenAPI ${spec.openapi} specification to ${targetPath}`);
