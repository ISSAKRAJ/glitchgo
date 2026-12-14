import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';

let envLoaded = false;

/**
 * Loads server/.env reliably whether the process starts in repo root or inside server/.
 */
export function loadServerEnv(): void {
  if (envLoaded) return;
  envLoaded = true;

  const candidates = [
    path.resolve(process.cwd(), '.env'),
    path.resolve(process.cwd(), 'server/.env'),
  ];

  for (const envPath of candidates) {
    if (fs.existsSync(envPath)) {
      dotenv.config({ path: envPath });
    }
  }
}

/**
 * Returns configured Super Admin emails (comma-separated env override with defaults).
 */
export function getSuperAdminEmails(): string[] {
  const configured = process.env.NEXT_PUBLIC_SUPER_ADMIN_EMAIL || process.env.SUPER_ADMIN_EMAILS;
  if (configured && configured.trim()) {
    return configured
      .split(',')
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean);
  }
  return ['issakrajraj@gmail.com', 'issakraj.123@gmail.com'];
}
