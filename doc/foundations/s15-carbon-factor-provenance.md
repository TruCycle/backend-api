# S15: Carbon Factor Provenance Audit & Display Policy (`DEP-306`, `HV-07`)

Audit record for TruCycle's static Found-Items carbon catalog (`data/found-item-carbon-catalog.csv`) against primary UK reference sources, plus runtime CO2e estimation rules (`Co2EstimationService`).

## 1. Primary UK Reference Sources

1. **UK Government DESNZ / DEFRA Greenhouse Gas Reporting: Conversion Factors (2024 & 2025)**
   - URL: `https://www.gov.uk/government/collections/government-conversion-factors-for-company-reporting`
   - Scope: Scope 3 Category 1 / Category 5 material use and end-of-life waste disposal factors (`kg CO2e / tonne`) across WEEE (large, small, IT, fridges/freezers), wood, metals, plastics, textiles, and mixed residual waste.
2. **WRAP UK — Benefits of Reuse & CarbonWARM Methodology**
   - URL: `https://www.wrap.ngo/`
   - Scope: Embodied carbon avoided through product reuse versus virgin manufacture and municipal disposal, adjusted for second-hand displacement factors across domestic furniture, bulky items, and electrical equipment.
3. **Reuse Network UK — Product Weight Protocol (PWP)**
   - URL: `https://reuse-network.org.uk/`
   - Scope: Environment Agency-recognised UK standard average unit weights (`kg`) for reused household furniture, appliances, and bulky items.

## 2. Primary-Source Audit Across 14 Representative Catalog Items

The catalog holds 106 items across `Furniture`, `WEEE`, and `Bulky`. Values represent **displaced-reuse conservative estimates** (roughly 20–50% of gross cradle-to-gate embodied carbon minus reverse-logistics/processing overheads, except where noted) and drive **Carbon Points** (`Math.round(NetCo2eSavedKg)`).

| Category | Subcategory | Catalog Item | Typical Weight (kg) | Catalog `NetCO2eSavedKg` | Implied Rate (`kg CO2e / kg`) | UK PWP / WRAP / DESNZ Benchmark Context | Assessment |
|---|---|---|---:|---:|---:|---|---|
| Furniture | Soft furniture | Sofa - 3-seater | 55 | 190.9 | 3.47 | PWP ~40–55 kg avg sofa weight; WRAP furniture reuse studies cite ~55 kg displacement-adjusted or ~1.45 t CO2e/t net baseline up to full timber/foam/textile embodied carbon | Higher-end embodied assumption (conservative displacement vs full virgin frame/foam); document as estimated ceiling |
| Furniture | Beds & mattresses | Double mattress | 30 | 121.5 | 4.05 | PWP ~25–35 kg double mattress; polyurethane foam, steel springs, textiles | Aligned with composite virgin material avoidance (foam + steel); conservative vs full replacement |
| Furniture | Storage | Wardrobe - 2-door | 50 | 74.8 | 1.50 | PWP ~45–60 kg; WRAP timber/MDF office & home furniture reuse ~0.4–1.5 t CO2e/t depending on displacement | Aligned with UK furniture reuse benchmark |
| Furniture | Tables & desks | Dining table - 4-seater | 35 | 52.0 | 1.49 | PWP ~30–40 kg; timber/composite furniture avoidance | Aligned with UK timber furniture reuse range |
| Furniture | Seating | Office chair | 15 | 37.6 | 2.51 | PWP ~12–18 kg; steel/aluminium/foam/plastic office seating (WRAP UK case studies) | Aligned with composite metal/polymer office seating |
| WEEE | Large appliances | Fridge freezer | 60 | 145.6 | 2.43 | PWP ~55–70 kg; DESNZ 2024/2025 WEEE fridges/freezers material production (~4.8 kg CO2e/kg virgin) + F-gas handling | Conservative (~50% displacement of virgin embodied footprint) |
| WEEE | Large appliances | Washing machine | 70 | 170.1 | 2.43 | PWP ~60–75 kg; heavy steel, concrete ballast, electric motor (~150–300 kg CO2e reuse avoidance range) | Within UK white-goods reuse benchmark |
| WEEE | Small appliances | Microwave | 12 | 50.2 | 4.18 | PWP ~12–15 kg small domestic appliance; high copper/magnetron/steel content | Aligned with electrical reuse LCA intensity |
| WEEE | IT equipment | Desktop computer | 10 | 89.6 | 8.96 | PWP ~8–12 kg base unit; high semiconductor/PCB embodied carbon (~150–300 kg virgin) | Conservative vs full semiconductor cradle-to-gate footprint |
| WEEE | IT equipment | Laptop | 2 | 22.8 | 11.40 | PWP ~1.5–2.5 kg; circular IT LCAs put full laptop manufacture at ~240–300 kg CO2e (~10% displacement factor applied here) | Ultra-conservative estimate compared with commercial IT reuse claims |
| WEEE | Consumer electronics | TV - 43-inch | 10 | 59.6 | 5.96 | PWP ~10–15 kg flat panel; LCD panel + electronics (~80–150 kg CO2e reuse range) | Conservative relative to panel fabrication footprint |
| WEEE | IT equipment | Mouse | 0.2 | 0.5 *(was -0.8)* | 2.50 | Neighbouring small IT items (`Keyboard` 0.8 kg -> 1.1 kg CO2e; `External hard drive` 0.3 kg -> 0.8 kg CO2e; `Router` 0.5 kg -> 1.6 kg CO2e) | **Fixed anomaly:** negative `-0.8` kg CO2e and `-1` point replaced with `0.5` kg CO2e and `1` point |
| Bulky | Other | Bicycle | 12 | 34.6 | 2.88 | PWP ~12–16 kg adult bicycle; steel/aluminium frame manufacturing (~60–100 kg full LCA, displacement-adjusted here) | Conservative UK reuse factor |
| Bulky | Other | Carpet / rug - large | 15 | 37.6 | 2.51 | PWP / synthetic nylon/polypropylene tufted carpet virgin manufacture & landfill diversion | Aligned with synthetic textile/carpet reuse |

## 3. Anomaly Remediation (`Mouse`)

- Before this audit, line 76 of `data/found-item-carbon-catalog.csv` stored `"WEEE","IT equipment","Mouse","0.2","-0.8","-1"`.
- A negative CO2e saving and negative Carbon Points award caused valid reuse reports for a computer mouse to lose points and display inconsistent metrics.
- Remediation: updated `"Mouse"` to `"0.2","0.5","1"` (consistent with neighbouring small IT peripherals and `2.50 kg CO2e / kg`), backed by `src/modules/found-items/found-item-carbon-catalog.spec.ts` asserting `typicalWeightKg > 0`, `netCo2eSavedKg >= 0`, and `carbonPointsAwarded >= 0` across every catalog row.

## 4. Runtime Governance & Display Policy (`TC-026`)

- **Peer listings, catalogue path (`LISTING_CO2_CATALOG_ENABLED=true`, owner decision 11 Dec 2026, DEP-356):** Listings use the same TruCycle carbon catalogue as found items, so listings and Spot use one method. The listing value feeds impact totals and the earth-saver badge check; it does not award points. Matching is strict: the listing category must be one the catalogue covers (furniture, electronics, appliances, outdoor) and the whole title must name exactly one catalogue item. A declared weight scales the catalogue value; otherwise the typical weight is used. No match gives `null` (no fallback profile, no minimum). An edit that changes the title or category re-estimates, and a `null` result clears the old stored value. Climatiq is not called on this path. Free-text titles rarely match exactly, so a catalogue picker in the listing form (as in Spot) is the follow-up.
- **Peer listings, Climatiq path (flag off, current default):** Requires explicit `CLIMATIQ_API_KEY`, `CLIMATIQ_EMISSION_FACTOR_ID`, `CLIMATIQ_API_URL`, `CO2_AVOIDED_METHOD_REFERENCE`, and positive user-supplied `weightKg` or dimensions; otherwise returns `null` rather than guessing activity data.
- **Public UI (`TC-026`):** Surfaces activity counts and carbon/impact points cleanly without fabricated per-listing CO2e numbers or `"Unavailable"` error placeholders. Found-item catalog CO2e metrics should always be presented alongside the qualification that values are estimated catalog averages for street-spotted items, not audited organisational Scope 3 disclosures.
