/**
 * Review 4, U6: imported metadata is bounded in production code — a hostile
 * token URI with 250k attributes (or megabyte strings) wrote one asset_traits
 * row per attribute and unbounded varchars, per anonymous request.
 */
import { TraitDao } from './trait-dao';
import { boundedAssetMetadata, METADATA_LIMITS } from './metadata-limits';

declare const describe: any, it: any, expect: any;

const HUGE = 250_000;
const long = (n: number) => 'x'.repeat(n);

const traitDao = (captured: any[][] = []) =>
  Object.assign(Object.create(TraitDao.prototype), {
    logger: { debug: () => 0, error: (e: unknown) => { throw e; } },
    sequelizeInstance: { transaction: async (fn: any) => fn({}) },
    assetTraitsRepository: {
      destroy: async () => 0,
      bulkCreate: async (rows: any[]) => {
        captured.push(rows);
        return rows;
      },
    },
  }) as TraitDao;

describe('U6: imported metadata is bounded', () => {
  it('normalizeTraits keeps at most METADATA_LIMITS.traits attributes, every field cut', () => {
    // 250k attributes; the first ones with 10k-character fields
    const attributes = Array.from({ length: HUGE }, (_, i) =>
      i < 5 ? { trait_type: long(10_000), value: long(10_000) } : { trait_type: `t${i}`, value: 'v' },
    );
    for (const input of [attributes, JSON.stringify(attributes)]) {
      const traits = traitDao().normalizeTraits(input);
      expect(traits.length).toBe(METADATA_LIMITS.traits);
      for (const t of traits) {
        expect(String(t.trait_type).length).toBeLessThanOrEqual(METADATA_LIMITS.traitText);
        expect(String(t.value).length).toBeLessThanOrEqual(METADATA_LIMITS.traitText);
      }
    }
    // an object of 250k keys
    const obj = Object.fromEntries(Array.from({ length: HUGE }, (_, i) => [`k${i}`, 'v']));
    expect(traitDao().normalizeTraits(obj).length).toBe(METADATA_LIMITS.traits);
  });

  it('updateAssetsTraits writes at most METADATA_LIMITS.traits rows per asset', async () => {
    const captured: any[][] = [];
    const big = long(5000);
    const traits = Array.from({ length: HUGE }, (_, i) => ({ [`k${i}`]: big, other: 'y' })) as any;
    await traitDao(captured).updateAssetsTraits([
      { assetId: 'a', collectionId: 'c', traits },
      { assetId: 'b', collectionId: 'c', traits: [{ trait_type: long(9000), value: long(9000) }] as any },
    ]);
    const rows = captured.flat();
    expect(rows.filter((r) => r.assetId === 'a').length).toBeLessThanOrEqual(METADATA_LIMITS.traits);
    expect(rows.filter((r) => r.assetId === 'b').length).toBe(1);
    for (const r of rows) {
      expect(r.traitType.length).toBeLessThanOrEqual(METADATA_LIMITS.traitText);
      expect(r.value.length).toBeLessThanOrEqual(METADATA_LIMITS.traitText);
    }
  });

  it('asset columns: text cut, over-long or non-text URLs dropped, data: art kept', () => {
    const svg = `data:image/svg+xml;base64,${long(100_000)}`;
    const m = boundedAssetMetadata(
      {
        name: long(1_000_000),
        description: long(1_000_000),
        image: `https://example.invalid/${long(1_000_000)}`,
        image_url: svg,
        external_url: { not: 'text' },
        animation_url: 42,
        background_color: long(1000),
        image_data: long(1_000_000),
      },
      `ipfs://${long(10)}`,
    );
    expect(m.name.length).toBe(METADATA_LIMITS.name);
    expect(m.description.length).toBe(METADATA_LIMITS.description);
    expect(m.imageUrl).toBe(svg); // the over-long https URL is dropped, the data: image kept
    expect(m.externalUrl).toBeUndefined();
    expect(m.animationUrl).toBe('42');
    expect(m.backgroundColor.length).toBe(METADATA_LIMITS.backgroundColor);
    expect(m.imageData).toBeNull();
    expect(m.tokenUri).toBe(`ipfs://${long(10)}`);
    expect(boundedAssetMetadata(undefined, `data:application/json,${long(1_000_000)}`).tokenUri).toBe('');
  });
});
