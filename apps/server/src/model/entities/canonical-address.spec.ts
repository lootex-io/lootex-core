import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { Sequelize } from 'sequelize-typescript';
import { ADDRESS_ATTRIBUTES, canonicalAddress } from './canonical-address';
import { entities } from './index';

// Review 4, B4 / U13: every address written through a model API is stored
// lowercase (the database CHECKs of migration 202612080043 refuse anything
// else). No database: the hooks run on built instances.
const CHECKSUMMED = '0xFc8E7bDa94874F6BaA591dD70aF0Fda1fCa201AB';
const LOWER = '0xfc8e7bda94874f6baa591dd70af0fda1fca201ab';

describe('canonical addresses (model hooks)', () => {
  // never connects: only builds instances and runs hooks
  const sequelize = new Sequelize({
    dialect: 'postgres',
    host: '127.0.0.1',
    port: 1,
    database: 'none',
    username: 'none',
    logging: false,
    models: entities,
  });
  afterAll(() => sequelize.close());

  const modelOf = (name: string) =>
    entities.find((model) => model.name === name) as any;

  it('canonicalAddress lowercases an address in any spelling and leaves the rest', () => {
    expect(canonicalAddress(CHECKSUMMED)).toBe(LOWER);
    expect(canonicalAddress(` 0X${LOWER.slice(2).toUpperCase()} `)).toBe(LOWER);
    expect(canonicalAddress(Buffer.from(CHECKSUMMED)).toString()).toBe(LOWER);
    expect(canonicalAddress('not-an-address')).toBe('not-an-address');
    expect(canonicalAddress('So1anaBase58AddressKeepsItsCase')).toBe(
      'So1anaBase58AddressKeepsItsCase',
    );
    expect(canonicalAddress(null)).toBeNull();
  });

  it.each(Object.entries(ADDRESS_ATTRIBUTES))(
    '%s: every listed attribute exists and every write path lowercases it',
    async (name, attributes) => {
      const model = modelOf(name);
      expect(model).toBeDefined();
      for (const attribute of attributes) {
        expect(Object.keys(model.rawAttributes)).toContain(attribute);
      }
      const values = Object.fromEntries(
        attributes.map((attribute) => [attribute, CHECKSUMMED]),
      );

      // create / save / upsert: beforeValidate and beforeSave
      for (const hook of ['beforeValidate', 'beforeSave']) {
        const instance = model.build({ ...values });
        await model.runHooks(hook, instance, {});
        for (const attribute of attributes) {
          expect(String(instance.getDataValue(attribute))).toBe(LOWER);
        }
      }

      // bulkCreate (no individual hooks)
      const bulk = [model.build({ ...values }), model.build({ ...values })];
      await model.runHooks('beforeBulkCreate', bulk, {});
      for (const instance of bulk) {
        for (const attribute of attributes) {
          expect(String(instance.getDataValue(attribute))).toBe(LOWER);
        }
      }

      // static Model.update: the values travel in options.attributes
      const options = { attributes: { ...values } };
      await model.runHooks('beforeBulkUpdate', options);
      for (const attribute of attributes) {
        expect(options.attributes[attribute]).toBe(LOWER);
      }
    },
  );

  // Review 5, V10: a loaded row keeps what it was loaded with unless the
  // caller changes it -- a duplicate quarantined by migration 202612080043
  // keeps a non-canonical spelling, and lowercasing it on an unrelated save()
  // hit the unique key it had lost (HTTP 500; reproduced in
  // scripts/upgrade-test.sh, save-quarantined.cjs)
  it.each(Object.entries(ADDRESS_ATTRIBUTES))(
    '%s: a loaded row is not re-canonicalised by validate / save hooks; a changed attribute is',
    async (name, attributes) => {
      const model = modelOf(name);
      const loaded = () => {
        const values = Object.fromEntries(
          attributes.map((attribute) => [attribute, CHECKSUMMED]),
        );
        return model.build(values, { isNewRecord: false, raw: true });
      };
      for (const hook of ['beforeValidate', 'beforeSave']) {
        const instance = loaded();
        await model.runHooks(hook, instance, {});
        for (const attribute of attributes) {
          expect(String(instance.getDataValue(attribute))).toBe(CHECKSUMMED);
          expect(instance.changed(attribute)).toBe(false);
        }
        const changed = loaded();
        changed.set(attributes[0], ` ${CHECKSUMMED} `);
        await model.runHooks(hook, changed, {});
        expect(String(changed.getDataValue(attributes[0]))).toBe(LOWER);
      }
    },
  );

  const QUARANTINABLE = [
    'Contract',
    'Currency',
    'Collection',
    'Wallet',
    'SeaportOrder',
    'SeaportOrderAsset',
    'SeaportOrderHistory',
  ];

  it.each(QUARANTINABLE)(
    '%s: legacy_quarantined is mapped and never written by the application',
    async (name) => {
      const model = modelOf(name);
      expect(model.rawAttributes.legacyQuarantined?.field).toBe('legacy_quarantined');
      // no default: an INSERT leaves the column to the database
      expect(model.rawAttributes.legacyQuarantined.defaultValue).toBeUndefined();

      const fresh = model.build({ legacyQuarantined: true });
      await expect(model.runHooks('beforeValidate', fresh, {})).rejects.toThrow(/set by migrations only/);

      for (const hook of ['beforeValidate', 'beforeSave']) {
        const row = model.build({ legacyQuarantined: true }, { isNewRecord: false, raw: true });
        await model.runHooks(hook, row, {}); // untouched: fine
        row.set('legacyQuarantined', false); // un-marking
        await expect(model.runHooks(hook, row, {})).rejects.toThrow(/set by migrations only/);
      }
      await expect(
        model.runHooks('beforeBulkUpdate', { attributes: { legacyQuarantined: false } }),
      ).rejects.toThrow(/set by migrations only/);
      await expect(
        model.runHooks('beforeUpsert', { legacyQuarantined: false }, {}),
      ).rejects.toThrow(/set by migrations only/);
      const options = { updateOnDuplicate: ['legacyQuarantined', 'updatedAt'] };
      await model.runHooks('beforeBulkCreate', [model.build({})], options);
      expect(options.updateOnDuplicate).toEqual(['updatedAt']);
    },
  );

  // guard: only addressHooks makes an address canonical; an entity that
  // lowercases an address attribute in its own hook does it on every save,
  // touched or not (what contract / collection did before review 5)
  it('no entity assigns an address attribute in its own hooks', () => {
    const attributes = new Set<string>(Object.values(ADDRESS_ATTRIBUTES).flat());
    const offenders: string[] = [];
    for (const file of readdirSync(__dirname).filter((f) => f.endsWith('.entity.ts'))) {
      const source = readFileSync(join(__dirname, file), 'utf8');
      for (const match of source.matchAll(/instance\.(\w+)\s*=[^=]/g)) {
        if (attributes.has(match[1])) {
          offenders.push(`${file}: instance.${match[1]} =`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
