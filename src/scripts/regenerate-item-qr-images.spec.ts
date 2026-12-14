import { handoffLandingUrl } from '../modules/handoff/handoff-config';

import { parseQrRegenerationArgs, planQrRegeneration, runQrRegeneration } from './regenerate-item-qr-images';

const CONFIRM = '--confirm=overwrite-exchange-item-qr-images';
const LIVE = '--frontend-live';
const enabled = { HANDOFF_V2_ENABLED: 'true', HANDOFF_TOKEN_SECRET: 'k'.repeat(48) };
const candidates = [
  { id: 'exchange-item', pickup_option: 'exchange', dropoff_location_id: null, qr_code_url: 'https://cdn.example/qrs/item-exchange-item.png' },
  { id: 'dropoff-item', pickup_option: 'donate', dropoff_location_id: 'shop', qr_code_url: 'https://cdn.example/qrs/item-dropoff-item.png' },
  { id: 'exchange-at-shop', pickup_option: 'exchange', dropoff_location_id: 'shop', qr_code_url: 'https://cdn.example/x.png' },
  { id: 'recycle-item', pickup_option: 'recycle', dropoff_location_id: null, qr_code_url: 'https://cdn.example/y.png' },
  { id: 'no-image', pickup_option: 'exchange', dropoff_location_id: null, qr_code_url: null },
];

function deps() {
  return {
    loadCandidates: jest.fn(async () => candidates),
    writeBackup: jest.fn<void, [string]>(),
    regenerate: jest.fn(async (itemId: string) => `https://cdn.example/qrs/item-${itemId}.png?v=2`),
    saveUrl: jest.fn(async () => undefined),
    log: jest.fn(),
  };
}

describe('Stored item QR regeneration script', () => {
  it('is a dry run unless both --apply and the explicit confirmation are given', () => {
    expect(parseQrRegenerationArgs([])).toEqual({ apply: false });
    expect(parseQrRegenerationArgs(['--apply', CONFIRM, LIVE])).toEqual({ apply: true });
    expect(() => parseQrRegenerationArgs(['--apply'])).toThrow(/confirm/);
    expect(() => parseQrRegenerationArgs(['--apply', CONFIRM])).toThrow(/--frontend-live/);
    expect(() => parseQrRegenerationArgs(['--apply', LIVE])).toThrow(/confirm/);
    expect(() => parseQrRegenerationArgs(['--everything'])).toThrow(/Unknown/);
  });

  it('only rewrites exchange items without a shop, because shop intake still scans the item QR', () => {
    expect(planQrRegeneration(candidates)).toEqual({
      regenerate: ['exchange-item'],
      skipped: { shop_intake: 2, not_exchange: 1, no_stored_image: 1 },
    });
  });

  it('reports counts in a dry run without uploading or writing', async () => {
    const dependencies = deps();
    const summary = await runQrRegeneration([], dependencies, enabled);

    expect(summary).toMatchObject({ apply: false, planned: 1, regenerated: 0, failed: 0 });
    expect(dependencies.regenerate).not.toHaveBeenCalled();
    expect(dependencies.saveUrl).not.toHaveBeenCalled();
    expect(dependencies.writeBackup).not.toHaveBeenCalled();
    expect(dependencies.log.mock.calls.flat().join('\n')).not.toContain('exchange-item');
  });

  it('refuses to apply while the handoff flag is off', async () => {
    const dependencies = deps();
    await expect(runQrRegeneration(['--apply', CONFIRM, LIVE], dependencies, {})).rejects.toThrow(/HANDOFF_V2_ENABLED/);
    expect(dependencies.loadCandidates).not.toHaveBeenCalled();
  });

  it('applies to the planned items only and keeps going after a failure', async () => {
    const dependencies = deps();
    const summary = await runQrRegeneration(['--apply', CONFIRM, LIVE], dependencies, enabled);

    expect(dependencies.regenerate.mock.calls).toEqual([['exchange-item']]);
    expect(dependencies.saveUrl.mock.calls).toEqual([['exchange-item', 'https://cdn.example/qrs/item-exchange-item.png?v=2']]);
    expect(summary).toMatchObject({ apply: true, planned: 1, regenerated: 1, failed: 0 });

    dependencies.regenerate.mockRejectedValueOnce(new Error('upload failed'));
    await expect(runQrRegeneration(['--apply', CONFIRM, LIVE], dependencies, enabled)).resolves.toMatchObject({ regenerated: 0, failed: 1 });
  });

  it('writes a rollback CSV row before each overwrite and the new URL after it', async () => {
    const dependencies = deps();
    const order: string[] = [];
    dependencies.writeBackup.mockImplementation((line: string) => { order.push(`backup:${line}`); });
    dependencies.regenerate.mockImplementation(async (itemId: string) => { order.push('overwrite'); return `https://cdn.example/new,${itemId}.png`; });

    await runQrRegeneration(['--apply', CONFIRM, LIVE], dependencies, enabled);

    expect(order).toEqual([
      'backup:item_id,old_url,new_url,status',
      'backup:exchange-item,https://cdn.example/qrs/item-exchange-item.png,,pending',
      'overwrite',
      'backup:exchange-item,https://cdn.example/qrs/item-exchange-item.png,"https://cdn.example/new,exchange-item.png",done',
    ]);
  });

  it('does not overwrite when the backup row cannot be written', async () => {
    const dependencies = deps();
    dependencies.writeBackup.mockImplementationOnce(() => undefined).mockImplementationOnce(() => { throw new Error('disk full'); });

    const summary = await runQrRegeneration(['--apply', CONFIRM, LIVE], dependencies, enabled);

    expect(dependencies.regenerate).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ regenerated: 0, failed: 1 });
  });

  it('encodes the handoff landing page, never an item id', () => {
    expect(handoffLandingUrl({})).toBe('https://trucycle.co.uk/handoff');
    expect(handoffLandingUrl({ FRONTEND_BASE_URL: 'https://staging.example' })).toBe('https://staging.example/handoff');
  });
});
