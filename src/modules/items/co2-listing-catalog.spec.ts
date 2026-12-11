import { Co2EstimationService } from './co2-estimation.service';

describe('Listing CO2e from the TruCycle carbon catalogue (flag LISTING_CO2_CATALOG_ENABLED)', () => {
  const fetchMock = jest.fn();
  const saved = { ...process.env };

  beforeEach(() => {
    process.env = { ...saved };
    delete process.env.LISTING_CO2_CATALOG_ENABLED;
    process.env.CLIMATIQ_API_KEY = 'synthetic-key';
    process.env.CLIMATIQ_EMISSION_FACTOR_ID = 'synthetic-factor';
    process.env.CLIMATIQ_API_URL = 'https://api.example.test/estimate';
    delete process.env.CO2_AVOIDED_METHOD_REFERENCE;
    global.fetch = fetchMock;
    fetchMock.mockReset();
  });
  afterAll(() => { process.env = saved; });

  it('flag off: listings keep the old behaviour (no method reference, so no estimate)', async () => {
    const value = await new Co2EstimationService().estimateSavedCo2Kg({ category: 'furniture', title: 'Sofa - 3-seater' });
    expect(value).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('flag on: a catalogue match gives the catalogue CO2e at typical weight', async () => {
    process.env.LISTING_CO2_CATALOG_ENABLED = 'true';
    const value = await new Co2EstimationService().estimateSavedCo2Kg({ category: 'furniture', title: 'Sofa - 3-seater' });
    expect(value).toBe(191);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('flag on: a declared weight scales the catalogue value', async () => {
    process.env.LISTING_CO2_CATALOG_ENABLED = 'true';
    const value = await new Co2EstimationService().estimateSavedCo2Kg({ category: 'furniture', title: 'Sofa - 3-seater', weightKg: 27.5 });
    expect(value).toBe(95);
  });

  it('flag on: no catalogue match gives no estimate (no invented fallback, no Climatiq call)', async () => {
    process.env.LISTING_CO2_CATALOG_ENABLED = 'true';
    process.env.CO2_AVOIDED_METHOD_REFERENCE = 'synthetic-reviewed-method-v1';
    const value = await new Co2EstimationService().estimateSavedCo2Kg({ category: 'books', title: 'Paperback novel', weightKg: 1 });
    expect(value).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([undefined, '', 'TRUE', '1', 'yes'])('only the exact value "true" turns the flag on (%p)', async flag => {
    if (flag === undefined) delete process.env.LISTING_CO2_CATALOG_ENABLED; else process.env.LISTING_CO2_CATALOG_ENABLED = flag;
    const value = await new Co2EstimationService().estimateSavedCo2Kg({ category: 'furniture', title: 'Sofa - 3-seater' });
    expect(value).toBeNull();
  });

  it('flag on: missing title or category gives no estimate', async () => {
    process.env.LISTING_CO2_CATALOG_ENABLED = 'true';
    const service = new Co2EstimationService();
    expect(await service.estimateSavedCo2Kg({ category: 'furniture' })).toBeNull();
    expect(await service.estimateSavedCo2Kg({ title: 'Sofa - 3-seater' })).toBeNull();
  });
});
