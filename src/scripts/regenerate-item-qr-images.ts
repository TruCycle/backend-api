/**
 * Handoff v2 maintenance: replace stored item QR images that encode the bare
 * item id (`<BACKEND>/qr/item/<id>/view` or `<id>`) with one that encodes the
 * public /handoff landing page. Admin/operator only: it needs production DB and
 * Cloudinary credentials and is never run by the app or CI.
 *
 *   Dry run (default, read-only):  npx ts-node -r tsconfig-paths/register src/scripts/regenerate-item-qr-images.ts
 *   Apply:  ... --apply --confirm=overwrite-exchange-item-qr-images --frontend-live [--backup=<file.csv>]
 *
 * Apply preconditions. The environment check (HANDOFF_V2_ENABLED and the secret) only reads the
 * OPERATOR's shell, not production, so --frontend-live is the operator's explicit confirmation
 * that handoff v2 is on in production and frontend F3 (the /handoff page) is live there.
 *
 * Rollback CSV: before each overwrite a row `item_id,old_url,,pending` is appended to the
 * backup file (default ./qr-regeneration-<UTC timestamp>.csv, never overwritten), and after it
 * `item_id,old_url,new_url,done`. To roll back an item, regenerate its item-id QR with
 * QrImageService.generateAndUploadItemQrPng(itemId) and NO item scope, or with
 * HANDOFF_V2_ENABLED off (with the flag on and an exchange scope it would produce the
 * /handoff QR again), then restore item.qr_code_url to old_url.
 * If the backup row cannot be written, that item is not overwritten.
 *
 * Scope: exchange items with no drop-off shop. Items with a drop-off shop are
 * skipped because partner shop intake (dropoff-in, claim-out, recycle) still
 * scans the item-id QR; rewriting those would break shop intake.
 */
import { isHandoffV2Enabled } from '../modules/handoff/handoff-config';

const CONFIRM_FLAG = '--confirm=overwrite-exchange-item-qr-images';
const FRONTEND_LIVE_FLAG = '--frontend-live';
const BACKUP_PREFIX = '--backup=';

export interface QrRegenerationCandidate {
  id: string;
  pickup_option: string;
  dropoff_location_id: string | null;
  qr_code_url: string | null;
}

export interface QrRegenerationDependencies {
  loadCandidates(): Promise<QrRegenerationCandidate[]>;
  regenerate(itemId: string): Promise<string>;
  saveUrl(itemId: string, url: string): Promise<void>;
  /** Appends one CSV line to the local rollback file; must throw if it cannot. */
  writeBackup(line: string): void;
  log(line: string): void;
}

export interface QrRegenerationPlan {
  regenerate: string[];
  skipped: { shop_intake: number; not_exchange: number; no_stored_image: number };
}

export function parseQrRegenerationArgs(argv: readonly string[]): { apply: boolean; backupPath?: string } {
  const unknown = argv.filter(
    (arg) => arg !== '--apply' && arg !== CONFIRM_FLAG && arg !== FRONTEND_LIVE_FLAG && !arg.startsWith(BACKUP_PREFIX),
  );
  if (unknown.length) throw new Error(`Unknown argument(s): ${unknown.join(' ')}`);
  const apply = argv.includes('--apply');
  if (apply && !argv.includes(CONFIRM_FLAG)) throw new Error(`--apply also requires ${CONFIRM_FLAG}`);
  if (apply && !argv.includes(FRONTEND_LIVE_FLAG)) {
    throw new Error(`--apply also requires ${FRONTEND_LIVE_FLAG}: confirm handoff v2 and frontend F3 are live in production`);
  }
  const backup = argv.find((arg) => arg.startsWith(BACKUP_PREFIX))?.slice(BACKUP_PREFIX.length);
  return backup ? { apply, backupPath: backup } : { apply };
}

function csvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function csvRow(fields: readonly string[]): string {
  return fields.map(csvField).join(',');
}

export function planQrRegeneration(rows: readonly QrRegenerationCandidate[]): QrRegenerationPlan {
  const plan: QrRegenerationPlan = { regenerate: [], skipped: { shop_intake: 0, not_exchange: 0, no_stored_image: 0 } };
  for (const row of rows) {
    if (!row.qr_code_url) plan.skipped.no_stored_image += 1;
    else if (row.dropoff_location_id) plan.skipped.shop_intake += 1;
    else if (row.pickup_option !== 'exchange') plan.skipped.not_exchange += 1;
    else plan.regenerate.push(row.id);
  }
  return plan;
}

export async function runQrRegeneration(
  argv: readonly string[],
  deps: QrRegenerationDependencies,
  environment: Readonly<Record<string, string | undefined>> = process.env,
) {
  const { apply } = parseQrRegenerationArgs(argv);
  if (apply && !isHandoffV2Enabled(environment)) {
    throw new Error('Refusing to apply: HANDOFF_V2_ENABLED must be true (with HANDOFF_TOKEN_SECRET set) so donors have the new handoff flow');
  }
  const candidates = await deps.loadCandidates();
  const plan = planQrRegeneration(candidates);
  // Counts only: item ids are not printed.
  deps.log(`${apply ? 'APPLY' : 'DRY RUN'}: ${plan.regenerate.length} exchange item QR image(s) to regenerate`);
  deps.log(`Skipped: ${plan.skipped.shop_intake} with a drop-off shop (shop intake scans them), ${plan.skipped.not_exchange} not exchange, ${plan.skipped.no_stored_image} without a stored image`);

  let regenerated = 0;
  let failed = 0;
  if (apply) {
    const oldUrls = new Map(candidates.map((row) => [row.id, row.qr_code_url ?? '']));
    deps.writeBackup(csvRow(['item_id', 'old_url', 'new_url', 'status']));
    for (const itemId of plan.regenerate) {
      const oldUrl = oldUrls.get(itemId) ?? '';
      try {
        deps.writeBackup(csvRow([itemId, oldUrl, '', 'pending']));
        const url = await deps.regenerate(itemId);
        deps.writeBackup(csvRow([itemId, oldUrl, url, 'done']));
        await deps.saveUrl(itemId, url);
        regenerated += 1;
      } catch {
        failed += 1;
      }
    }
    deps.log(`Regenerated ${regenerated}, failed ${failed}`);
  }
  return { apply, planned: plan.regenerate.length, regenerated, failed };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const { apply, backupPath } = parseQrRegenerationArgs(argv);
  const fs = await import('node:fs');
  const backupFile = backupPath || `qr-regeneration-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`;
  if (apply) {
    // Create it now and refuse to reuse an existing file.
    fs.writeFileSync(backupFile, '', { flag: 'wx', mode: 0o600 });
    console.log(`Rollback CSV: ${backupFile}`);
  }
  await import('dotenv/config');
  await import('reflect-metadata');
  const { DataSource } = await import('typeorm');
  const { default: configuration } = await import('../config/configuration');
  const { buildDatabaseOptions } = await import('../database/database-options');
  const { QrImageService } = await import('../modules/qr/qr-image.service');

  const dataSource = new DataSource({ ...buildDatabaseOptions(configuration().db), logging: false, entities: [], migrations: [] });
  await dataSource.initialize();
  try {
    const qr = new QrImageService();
    await runQrRegeneration(argv, {
      loadCandidates: () => dataSource.query(
        "SELECT id, pickup_option::text AS pickup_option, dropoff_location_id, qr_code_url FROM public.item WHERE qr_code_url IS NOT NULL AND status <> 'complete'",
      ),
      regenerate: (itemId) => qr.regenerateItemQrAsHandoffLanding(itemId),
      writeBackup: (line) => fs.appendFileSync(backupFile, `${line}\n`),
      saveUrl: async (itemId, url) => {
        await dataSource.query('UPDATE public.item SET qr_code_url = $2 WHERE id = $1', [itemId, url]);
      },
      log: (line) => console.log(line),
    });
  } finally {
    await dataSource.destroy();
  }
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error && /^(Unknown argument|--apply|Refusing|EEXIST)/.test(error.message) ? error.message : 'QR regeneration failed; inspect restricted operational logs.');
    process.exitCode = 1;
  });
}
