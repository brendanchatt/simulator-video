import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const toolDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * Load GEMINI_API_KEY from analyzer/.env.local when not already set.
 * Format: KEY=value (optional quotes). Lines starting with # are ignored.
 */
export function loadEnv() {
  if (process.env.GEMINI_API_KEY) return;

  const envPath = path.join(toolDir, '.env.local');
  if (!fs.existsSync(envPath)) return;

  const content = fs.readFileSync(envPath, 'utf8');
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;

    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (!process.env[key]) process.env[key] = value;
  }
}
