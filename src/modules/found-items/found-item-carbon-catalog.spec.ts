import {
  findFoundItemCarbonCatalogEntry,
  findFoundItemCarbonCatalogEntryBySelection,
  getFoundItemCarbonCatalog,
} from './found-item-carbon-catalog';

describe('Found-item carbon catalog integrity', () => {
  it('loads all catalog rows with valid positive weights and non-negative CO2e and points', () => {
    const entries = getFoundItemCarbonCatalog();

    expect(entries.length).toBeGreaterThanOrEqual(100);

    for (const entry of entries) {
      expect(entry.category.length).toBeGreaterThan(0);
      expect(entry.subcategory.length).toBeGreaterThan(0);
      expect(entry.item.length).toBeGreaterThan(0);
      expect(Number.isFinite(entry.typicalWeightKg)).toBe(true);
      expect(entry.typicalWeightKg).toBeGreaterThan(0);
      expect(Number.isFinite(entry.netCo2eSavedKg)).toBe(true);
      expect(entry.netCo2eSavedKg).toBeGreaterThanOrEqual(0);
      expect(Number.isFinite(entry.carbonPointsAwarded)).toBe(true);
      expect(entry.carbonPointsAwarded).toBeGreaterThanOrEqual(0);
    }
  });

  it('returns non-negative CO2e and points for Mouse after fixing the negative entry', () => {
    const entry = findFoundItemCarbonCatalogEntryBySelection({
      sourceCategory: 'WEEE',
      subcategory: 'IT equipment',
      item: 'Mouse',
    });

    expect(entry).not.toBeNull();
    expect(entry?.typicalWeightKg).toBe(0.2);
    expect(entry?.netCo2eSavedKg).toBeGreaterThan(0);
    expect(entry?.carbonPointsAwarded).toBeGreaterThanOrEqual(1);
    expect(findFoundItemCarbonCatalogEntry('electronics', 'Mouse')?.item).toBe('Mouse');
  });
});
