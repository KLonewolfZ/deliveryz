// Copy the live database to data/backups/delivery-<time>.db (safe while the server is running).
//   npm run backup            DB_PATH=... BACKUP_DIR=... to override
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { readdirSync, unlinkSync } from 'node:fs';
import { Store } from './store.js';

const dataDir = fileURLToPath(new URL('../data/', import.meta.url));
const dbPath = process.env.DB_PATH ?? path.join(dataDir, 'delivery.db');
const dir = process.env.BACKUP_DIR ?? path.join(dataDir, 'backups');
const keep = Number(process.env.BACKUP_KEEP ?? 14);

const store = new Store(dbPath);
const file = path.join(dir, `delivery-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
store.backup(file);
console.log(`backup written: ${file}  (${Object.entries(store.counts()).map(([k, v]) => `${v} ${k}`).join(', ')})`);
store.close();
// keep the newest N backups
const old = readdirSync(dir).filter((f) => /^delivery-.*\.db$/.test(f)).sort().reverse().slice(keep);
for (const f of old) { unlinkSync(path.join(dir, f)); console.log(`removed old backup ${f}`); }
