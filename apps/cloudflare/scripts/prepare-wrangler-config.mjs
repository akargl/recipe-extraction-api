import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLACEHOLDER_DB_ID = '00000000-0000-0000-0000-000000000000';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPTIONAL_VARS = ['PUBLIC_BASE_URL', 'IMPORTLY_MAX_COST_DOLLARS'];

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(scriptDir, '..');

function parseArgs(argv) {
  let outPath = path.join(appDir, 'wrangler.toml');
  let templatePath = path.join(appDir, 'wrangler.toml.example');
  let force = false;
  let allowPlaceholder = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--force') {
      force = true;
    } else if (arg === '--allow-placeholder') {
      allowPlaceholder = true;
    } else if (arg === '--out' && argv[i + 1]) {
      outPath = path.resolve(argv[++i]);
    } else if (arg === '--template' && argv[i + 1]) {
      templatePath = path.resolve(argv[++i]);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { outPath, templatePath, force, allowPlaceholder };
}

function injectOptionalVars(toml, env) {
  const additions = [];
  for (const key of OPTIONAL_VARS) {
    const raw = env[key]?.trim();
    if (!raw) continue;
    const keyLine = new RegExp(`^${key}\\s*=.*$`, 'm');
    const serialized = `${key} = ${JSON.stringify(raw)}`;
    if (keyLine.test(toml)) {
      toml = toml.replace(keyLine, serialized);
    } else {
      additions.push(serialized);
    }
  }

  if (additions.length === 0) return toml;

  const varsHeader = /^\[vars\]\r?\n/m;
  if (!varsHeader.test(toml)) {
    throw new Error('Missing [vars] section in wrangler.toml.example');
  }
  return toml.replace(varsHeader, (match) => `${match}${additions.join('\n')}\n`);
}

function main() {
  const { outPath, templatePath, force, allowPlaceholder } = parseArgs(process.argv.slice(2));

  if (fs.existsSync(outPath) && !force) {
    console.log(`[cf:prepare] ${path.relative(appDir, outPath) || outPath} already exists; keeping existing file.`);
    return;
  }

  const dbId = (process.env.CLOUDFLARE_D1_DATABASE_ID ?? '').trim();
  if (!dbId) {
    throw new Error(
      'Missing CLOUDFLARE_D1_DATABASE_ID environment variable. Set it in Cloudflare Workers Builds (Settings -> Build -> Build variables and secrets) or copy wrangler.toml.example manually for local development.',
    );
  }
  if (!UUID_PATTERN.test(dbId)) {
    throw new Error(`Invalid CLOUDFLARE_D1_DATABASE_ID "${dbId}": expected a D1 UUID.`);
  }
  if (dbId === PLACEHOLDER_DB_ID && !allowPlaceholder) {
    throw new Error(
      'CLOUDFLARE_D1_DATABASE_ID is set to the placeholder UUID. Provide your real Cloudflare D1 database_id.',
    );
  }

  const template = fs.readFileSync(templatePath, 'utf8');
  if (!template.includes(PLACEHOLDER_DB_ID)) {
    throw new Error(`Placeholder database_id (${PLACEHOLDER_DB_ID}) not found in ${templatePath}`);
  }

  let rendered = template.replace(PLACEHOLDER_DB_ID, dbId);
  rendered = injectOptionalVars(rendered, process.env);

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, rendered, 'utf8');
  console.log(`[cf:prepare] Generated ${path.relative(appDir, outPath) || outPath} from template.`);
}

main();
