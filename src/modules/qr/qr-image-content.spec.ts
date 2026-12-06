import { ItemPickupOption } from '../items/item.entity';

import { itemQrContent } from './qr-image.service';

const ITEM = '0b9f3c7e-4a51-4c1a-9d33-0f1a2b3c4d5e';
const backend = { BACKEND_BASE_URL: 'https://api.example/' };
const enabled = { ...backend, HANDOFF_V2_ENABLED: 'true', HANDOFF_TOKEN_SECRET: 'k'.repeat(48), FRONTEND_BASE_URL: 'https://app.example' };
const exchange = { pickupOption: ItemPickupOption.EXCHANGE, dropoffLocationId: null };

describe('Stored item QR payload', () => {
  it('keeps the item-id URL while the handoff flag is off', () => {
    expect(itemQrContent(ITEM, exchange, backend)).toBe(`https://api.example/qr/item/${ITEM}/view`);
    expect(itemQrContent(ITEM, undefined, backend)).toBe(`https://api.example/qr/item/${ITEM}/view`);
    expect(itemQrContent(ITEM, exchange, {})).toBe(ITEM);
  });

  it('encodes the handoff landing page, not the item id, for exchange items without a shop when the flag is on', () => {
    const content = itemQrContent(ITEM, exchange, enabled);
    expect(content).toBe('https://app.example/handoff');
    expect(content).not.toContain(ITEM);
  });

  it.each([
    ['a donation with a drop-off shop', { pickupOption: ItemPickupOption.DONATE, dropoffLocationId: 'shop' }],
    ['an exchange routed through a shop', { pickupOption: ItemPickupOption.EXCHANGE, dropoffLocationId: 'shop' }],
    ['a recycle item', { pickupOption: ItemPickupOption.RECYCLE, dropoffLocationId: null }],
    ['an item of unknown scope', undefined],
  ])('keeps the item-id URL for %s, which shop intake scans', (_label, scope) => {
    expect(itemQrContent(ITEM, scope, enabled)).toBe(`https://api.example/qr/item/${ITEM}/view`);
  });
});
