import { Co2EstimationService, listingCo2CatalogRecalcNeeded, listingCo2ValueToStore } from './co2-estimation.service';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateItemDto } from './dto/create-item.dto';

describe('Listing measurements contract', () => {
  const listing = { title: 'Chair', condition: 'good', category: 'furniture',
    address_line: 'Synthetic address', postcode: 'E16 2RD', pickup_option: 'exchange' };
  it('accepts unknown measurements without inventing activity values', async () => {
    const dto = plainToInstance(CreateItemDto, listing);
    expect(await validate(dto)).toEqual([]);
    for (const key of ['sizeUnit', 'sizeLength', 'sizeBreadth', 'sizeHeight', 'weightKg'] as const) expect(dto[key]).toBeUndefined();
    expect(await new Co2EstimationService().estimateSavedCo2Kg(dto)).toBeNull();
  });
  it.each(['size_length', 'size_breadth', 'size_height', 'weight_kg'])('still rejects invalid declared %s', async key => {
    expect((await validate(plainToInstance(CreateItemDto, { ...listing, [key]: -1 }))).length).toBeGreaterThan(0);
    expect((await validate(plainToInstance(CreateItemDto, { ...listing, [key]: 'unknown' }))).length).toBeGreaterThan(0);
  });
  it('preserves genuinely supplied measurements', async () => {
    const dto = plainToInstance(CreateItemDto, { ...listing, size_unit: 'm', size_length: 2, size_breadth: 1, size_height: 0.5, weight_kg: 7 });
    expect(await validate(dto)).toEqual([]);
    expect(dto).toMatchObject({ sizeUnit: 'm', sizeLength: 2, sizeBreadth: 1, sizeHeight: 0.5, weightKg: 7 });
  });
});

describe('Avoided emissions estimation boundary', () => {
  const fetchMock = jest.fn();
  const configured = () => new Co2EstimationService();
  beforeEach(() => {
    process.env.CLIMATIQ_API_KEY = 'synthetic-key';
    process.env.CLIMATIQ_EMISSION_FACTOR_ID = 'synthetic-factor';
    process.env.CLIMATIQ_API_URL = 'https://api.example.test/estimate';
    process.env.CO2_AVOIDED_METHOD_REFERENCE = 'synthetic-reviewed-method-v1';
    global.fetch = fetchMock;
    fetchMock.mockReset();
  });
  afterEach(() => { jest.useRealTimers(); });
  it.each(['CLIMATIQ_API_KEY', 'CLIMATIQ_EMISSION_FACTOR_ID', 'CLIMATIQ_API_URL', 'CO2_AVOIDED_METHOD_REFERENCE'])('does not invent missing %s', async key => {
    delete process.env[key];
    expect(await configured().estimateSavedCo2Kg({ weightKg: 1 })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each([{}, {weightKg: -1}, {weightKg: 0}, {weightKg: NaN}, {sizeUnit:'unknown',sizeLength:1,sizeBreadth:1,sizeHeight:1}])('requires positive supported activity %j', async input => {
    expect(await configured().estimateSavedCo2Kg(input as never)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each([[1000,'g',1],[1,'kg',1],[1,'t',1000],[0,'kg',0],[-1,'kg',null],['1','kg',null],[1,'lb',null],[1,undefined,null],[Infinity,'kg',null]])('validates value/unit %s/%s', async (co2e, co2e_unit, expected) => {
    fetchMock.mockResolvedValue({ok:true,json:async()=>({co2e,co2e_unit})});
    expect(await configured().estimateSavedCo2Kg({weightKg:1})).toBe(expected);
  });
  it('converts dimensions without fabricating weight and blocks redirects', async () => {
    fetchMock.mockResolvedValue({ok:true,json:async()=>({co2e:1,co2e_unit:'kg'})});
    await configured().estimateSavedCo2Kg({sizeUnit:'inch',sizeLength:1,sizeBreadth:1,sizeHeight:1});
    const [, request] = fetchMock.mock.calls[0];
    expect(request.redirect).toBe('error');
    expect(JSON.parse(request.body).parameters).toEqual({volume:0.0254**3,volume_unit:'m3'});
  });
  it.each(['fetch','body'])('bounds %s even when provider ignores abort', async part => {
    jest.useFakeTimers();
    fetchMock.mockReturnValue(part === 'fetch' ? new Promise(()=>undefined) : Promise.resolve({ok:true,json:()=>new Promise(()=>undefined)}));
    const result = configured().estimateSavedCo2Kg({weightKg:1});
    await jest.advanceTimersByTimeAsync(10_000);
    expect(await result).toBeNull();
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
  });
  it('does not read an error body or retry', async () => {
    const json=jest.fn();fetchMock.mockResolvedValue({ok:false,status:429,json});
    expect(await configured().estimateSavedCo2Kg({weightKg:1})).toBeNull();
    expect(json).not.toHaveBeenCalled();expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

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

  it.each([
    ['books', 'Book'],
    ['kitchenware', 'Cast iron pan'],
    ['kitchenware', 'Toaster rack'],
    ['kids', 'Mickey Mouse toy'],
    ['kids', 'Toy keyboard'],
    ['clothing', 'Ironing board'],
    ['clothing', 'Laptop bag'],
    ['clothing', 'Bicycle helmet'],
    ['other', 'a'],
    ['other', 'TV remote'],
    ['other', 'Fridge magnets'],
    ['other', 'Sofa cushion covers'],
    ['other', 'Mattress protector single'],
    ['other', 'Kettlebell 16kg'],
    ['other', 'Printer ink cartridges'],
    ['other', 'Monitor arm'],
    ['furniture', 'Sofa cushion covers'],
    ['furniture', 'Sofa'],
    ['electronics', 'Fridge magnets'],
    ['electronics', 'Monitor arm'],
    ['furniture', 'So'],
  ])('flag on: weak or partial match gives no estimate (%s, %p)', async (category, title) => {
    process.env.LISTING_CO2_CATALOG_ENABLED = 'true';
    expect(await new Co2EstimationService().estimateSavedCo2Kg({ category, title })).toBeNull();
    expect(await new Co2EstimationService().estimateSavedCo2Kg({ category, title, weightKg: 5 })).toBeNull();
  });

  it('flag on: a covered category with the exact item name matches, whatever the case and punctuation', async () => {
    process.env.LISTING_CO2_CATALOG_ENABLED = 'true';
    expect(await new Co2EstimationService().estimateSavedCo2Kg({ category: 'Furniture', title: '  sofa 3 seater ' })).toBe(191);
  });

  it('flag on: a near-zero declared weight gives no estimate, not 0', async () => {
    process.env.LISTING_CO2_CATALOG_ENABLED = 'true';
    expect(await new Co2EstimationService().estimateSavedCo2Kg({ category: 'furniture', title: 'Sofa - 3-seater', weightKg: 0.01 })).toBeNull();
  });

  describe('update rules', () => {
    it('flag on: a title or category change re-estimates', () => {
      process.env.LISTING_CO2_CATALOG_ENABLED = 'true';
      expect(listingCo2CatalogRecalcNeeded({ title: 'New title' })).toBe(true);
      expect(listingCo2CatalogRecalcNeeded({ category: 'furniture' })).toBe(true);
      expect(listingCo2CatalogRecalcNeeded({})).toBe(false);
    });
    it('flag off: a title or category change does not re-estimate (same as main)', () => {
      expect(listingCo2CatalogRecalcNeeded({ title: 'New title', category: 'furniture' })).toBe(false);
    });
    it('flag on: a null estimate clears an old stored figure', () => {
      process.env.LISTING_CO2_CATALOG_ENABLED = 'true';
      expect(listingCo2ValueToStore(null)).toBeNull();
      expect(listingCo2ValueToStore(42)).toBe(42);
    });
    it('flag off: a null estimate leaves the stored figure (same as main)', () => {
      expect(listingCo2ValueToStore(null)).toBeUndefined();
      expect(listingCo2ValueToStore(42)).toBe(42);
    });
  });
});
