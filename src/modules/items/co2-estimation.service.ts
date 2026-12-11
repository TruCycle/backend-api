import { Injectable, Logger } from '@nestjs/common';

import { safeFailure } from '../../common/utils/safe-log';
import { findListingCarbonCatalogEntry } from '../found-items/found-item-carbon-catalog';

export interface Co2Input {
  weightKg?: number | null;
  sizeUnit?: 'm' | 'inch' | 'ft' | null;
  sizeLength?: number | null;
  sizeBreadth?: number | null;
  sizeHeight?: number | null;
  /** Used only by the TruCycle carbon catalogue path (LISTING_CO2_CATALOG_ENABLED). */
  category?: string | null;
  title?: string | null;
}

/** An activity-emissions response alone does not establish avoided emissions. */
@Injectable()
export class Co2EstimationService {
  private readonly logger = new Logger(Co2EstimationService.name);
  private readonly apiKey = process.env.CLIMATIQ_API_KEY || '';
  private readonly factorId = process.env.CLIMATIQ_EMISSION_FACTOR_ID || '';
  private readonly endpoint = process.env.CLIMATIQ_API_URL || '';
  private readonly methodReference = process.env.CO2_AVOIDED_METHOD_REFERENCE || '';
  private readonly timeoutMs = 10_000;

  private toCubicMeters(input: Co2Input): number | null {
    const { sizeUnit, sizeLength, sizeBreadth, sizeHeight } = input;
    if (![sizeLength, sizeBreadth, sizeHeight].every(value => typeof value === 'number' && Number.isFinite(value) && value > 0)) return null;
    const scale = sizeUnit === 'm' ? 1 : sizeUnit === 'inch' ? 0.0254 : sizeUnit === 'ft' ? 0.3048 : null;
    if (scale === null) return null;
    const volume = sizeLength! * sizeBreadth! * sizeHeight! * scale ** 3;
    return Number.isFinite(volume) && volume > 0 ? volume : null;
  }

  /**
   * One method for listings and Spot: the reviewed TruCycle carbon catalogue
   * (data/found-item-carbon-catalog.csv, see DEP-306). Only a strict catalogue
   * match (covered category, whole title names one item) gives a figure; no
   * match gives null. Climatiq is not called on this path.
   */
  private estimateFromCatalog(input: Co2Input): number | null {
    const category = typeof input.category === 'string' ? input.category.trim() : '';
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    if (!category || !title) return null;
    const weight = typeof input.weightKg === 'number' && Number.isFinite(input.weightKg) && input.weightKg > 0 ? input.weightKg : null;
    const entry = findListingCarbonCatalogEntry(category, title);
    if (!entry || !Number.isFinite(entry.netCo2eSavedKg) || entry.netCo2eSavedKg < 0) return null;
    const resolvedWeight = Math.round((weight ?? entry.typicalWeightKg) * 10) / 10;
    if (!(resolvedWeight > 0)) return null;
    const value = entry.typicalWeightKg > 0 ? (entry.netCo2eSavedKg / entry.typicalWeightKg) * resolvedWeight : entry.netCo2eSavedKg;
    return Number.isFinite(value) ? Math.max(0, Math.round(value)) : null;
  }

  async estimateSavedCo2Kg(input: Co2Input): Promise<number | null> {
    if (isListingCo2CatalogEnabled()) {
      try {
        return this.estimateFromCatalog(input);
      } catch (error) {
        this.logger.warn(safeFailure('co2_estimate_catalog', error));
        return null;
      }
    }
    // This reference identifies the reviewed factor, counterfactual, boundaries
    // and version. Configuring it is a release decision, not proof supplied by code.
    if (!this.apiKey || !this.factorId || !this.methodReference.trim()) return null;
    let endpoint: URL;
    try { endpoint = new URL(this.endpoint); } catch { return null; }
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) return null;
    const weight = typeof input.weightKg === 'number' && Number.isFinite(input.weightKg) && input.weightKg > 0 ? input.weightKg : null;
    const volume = this.toCubicMeters(input);
    if (weight === null && volume === null) return null;

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const operation = (async () => {
        const response = await fetch(endpoint.toString(), {
          method: 'POST', redirect: 'error', signal: controller.signal,
          headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ emission_factor: { id: this.factorId }, parameters: {
            ...(weight === null ? {} : { weight, weight_unit: 'kg' }),
            ...(volume === null ? {} : { volume, volume_unit: 'm3' }),
          } }),
        });
        if (!response.ok) {
          this.logger.warn({ operation: 'co2_estimate', provider: 'climatiq', status: response.status });
          return null;
        }
        const body: unknown = await response.json();
        if (!body || typeof body !== 'object') return null;
        const { co2e, co2e_unit: unit } = body as Record<string, unknown>;
        if (typeof co2e !== 'number' || !Number.isFinite(co2e) || co2e < 0) return null;
        const scale = unit === 'kg' ? 1 : unit === 'g' ? 0.001 : unit === 't' || unit === 'tonne' ? 1000 : null;
        if (scale === null) return null;
        const value = co2e * scale;
        return Number.isFinite(value) && Number.isFinite(value * 100) ? Math.round(value * 100) / 100 : null;
      })();
      const deadline = new Promise<null>(resolve => { timer = setTimeout(() => { controller.abort(); resolve(null); }, this.timeoutMs); });
      return await Promise.race([operation, deadline]);
    } catch (error) {
      this.logger.warn(safeFailure('co2_estimate', error));
      return null;
    } finally { if (timer) clearTimeout(timer); }
  }
}

export function isListingCo2CatalogEnabled(): boolean {
  return process.env.LISTING_CO2_CATALOG_ENABLED === 'true';
}

/** On the catalogue path a title or category change must re-estimate. */
export function listingCo2CatalogRecalcNeeded(changes: { title?: unknown; category?: unknown }): boolean {
  return isListingCo2CatalogEnabled() && (changes.title !== undefined || changes.category !== undefined);
}

/**
 * The value to store after a re-estimate, or undefined to leave the stored value.
 * On the catalogue path a null estimate clears an old figure, so an edited
 * listing does not keep a saving it no longer supports.
 */
export function listingCo2ValueToStore(estimated: number | null): number | null | undefined {
  if (typeof estimated === 'number') return estimated;
  return isListingCo2CatalogEnabled() ? null : undefined;
}
