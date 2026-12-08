import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { openApiDocument } from "../src/openapi.js";

const outputArg = process.argv[2]?.trim() || "openapi.json";
const targetPath = resolve(process.cwd(), outputArg);

await writeFile(targetPath, `${JSON.stringify(openApiDocument, null, 2)}\n`, "utf8");
console.log(`Wrote OpenAPI ${openApiDocument.openapi} specification to ${targetPath}`);
