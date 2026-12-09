import { UpdateOptions } from 'sequelize';
import { Model } from 'sequelize-typescript';

/**
 * The one stored form of an EVM address: '0x' + 40 lowercase hex digits
 * (review 4, B4 / U13). Every address column has a CHECK for it
 * (db/migrations/202612080043_address_canonical.sql; inventory in
 * verification/sql-inventory.md, "Address columns"), so readers compare with
 * `= lower(:address)`.
 *
 * The model hooks below lowercase what is written through a model API
 * (create, save, update, upsert, bulkCreate, static update). A value that is
 * not an address in any spelling is left as it is: the CHECK refuses it, the
 * write fails loudly instead of storing something no reader would find.
 * Raw SQL writers must write the canonical form themselves.
 */
const ADDRESS = /^\s*0[xX][0-9a-fA-F]{40}\s*$/;

/** The canonical form of an address (string or a Buffer holding its text); anything else unchanged. */
export const canonicalAddress = <T>(value: T): T => {
  if (typeof value === 'string') {
    return (
      ADDRESS.test(value) ? `0x${value.trim().slice(2).toLowerCase()}` : value
    ) as T;
  }
  if (Buffer.isBuffer(value)) {
    const text = value.toString('latin1');
    if (ADDRESS.test(text)) {
      const canonical = `0x${text.trim().slice(2).toLowerCase()}`;
      return (canonical === text ? value : Buffer.from(canonical)) as T;
    }
  }
  return value;
};

/**
 * Lowercases the address attributes of a model instance that are being
 * WRITTEN: every attribute of a new record, and on a loaded row only the
 * attributes the caller changed (hooks: validate, save, bulk create).
 *
 * An attribute the caller did not touch is left as loaded (review 5, V10): a
 * row a migration quarantined as a duplicate (`legacy_quarantined`, migration
 * 202612080043) keeps a non-canonical spelling of an address another row
 * holds; rewriting it on an unrelated save() put it on the unique key it had
 * lost (a unique violation, an HTTP 500). A row that is not quarantined is
 * canonical already (the database CHECK), so nothing is lost.
 */
export const canonicaliseInstance = (
  instance: Model,
  attributes: readonly string[],
): void => {
  for (const attribute of attributes) {
    if (!instance.isNewRecord && !instance.changed(attribute as never)) continue;
    const value = instance.getDataValue(attribute as never);
    if (value === undefined || value === null) continue;
    const canonical = canonicalAddress(value);
    if (canonical !== value) {
      instance.setDataValue(attribute as never, canonical as never);
    }
  }
};

/** Lowercases address attributes in a plain values object (hook: static Model.update). */
export const canonicaliseValues = (
  values: Record<string, unknown> | undefined,
  attributes: readonly string[],
): void => {
  if (!values) return;
  for (const attribute of attributes) {
    if (attribute in values) {
      values[attribute] = canonicalAddress(values[attribute]);
    }
  }
};

/**
 * `legacy_quarantined` (migrations 202612080042 / 202612080043) is set by
 * migrations only and never changed by the application (review 5, V10): the
 * database refuses setting it, and these hooks refuse a write that sets or
 * clears it, so a quarantined row is never un-marked by a save that happened
 * to carry the attribute. Clearing it is an operator's step in SQL after the
 * row was fixed by hand (README, upgrade notes).
 */
export const QUARANTINE_ATTRIBUTE = 'legacyQuarantined';

const refuseQuarantineWrite = (where: string): never => {
  throw new Error(
    `${where}: legacy_quarantined is set by migrations only; the application never writes it`,
  );
};

const guardInstance = (instance: Model) => {
  const model = instance.constructor as { rawAttributes?: Record<string, unknown> };
  if (!model.rawAttributes || !(QUARANTINE_ATTRIBUTE in model.rawAttributes)) return;
  const value = instance.getDataValue(QUARANTINE_ATTRIBUTE as never) as unknown;
  if (instance.isNewRecord ? value === true : instance.changed(QUARANTINE_ATTRIBUTE as never)) {
    refuseQuarantineWrite((instance.constructor as { name: string }).name);
  }
};

/**
 * Model hooks for `@Table({ hooks })`: canonical addresses -- beforeValidate
 * (create, save, upsert), beforeSave (save: a value changed by a hook is
 * written too), beforeBulkCreate (bulkCreate without individualHooks),
 * beforeBulkUpdate (static Model.update) -- and the `legacy_quarantined`
 * guard on the same paths (plus upsert, and bulkCreate's updateOnDuplicate,
 * from which the flag is removed: a conflict never un-marks a row).
 */
export const addressHooks = (attributes: readonly string[]) => ({
  beforeValidate: (instance: Model) => {
    guardInstance(instance);
    canonicaliseInstance(instance, attributes);
  },
  beforeSave: (instance: Model) => {
    guardInstance(instance);
    canonicaliseInstance(instance, attributes);
  },
  beforeBulkCreate: (
    instances: Model[],
    options?: { updateOnDuplicate?: string[] },
  ) => {
    instances.forEach((instance) => {
      guardInstance(instance);
      canonicaliseInstance(instance, attributes);
    });
    if (options?.updateOnDuplicate) {
      options.updateOnDuplicate = options.updateOnDuplicate.filter(
        (attribute) => attribute !== QUARANTINE_ATTRIBUTE,
      );
    }
  },
  // (typed as the attributes object it is at run time: Model.upsert passes
  // the caller's values)
  beforeUpsert: (values: Model) => {
    if (values && QUARANTINE_ATTRIBUTE in (values as object)) refuseQuarantineWrite('upsert');
  },
  // Model.update puts the values in options.attributes for this hook
  // (sequelize/lib/model.js); the type of UpdateOptions does not declare it
  beforeBulkUpdate: (options: UpdateOptions) => {
    const values = (options as { attributes?: Record<string, unknown> }).attributes;
    if (values && QUARANTINE_ATTRIBUTE in values) refuseQuarantineWrite('update');
    canonicaliseValues(values, attributes);
  },
});

/** The address attributes of each model, by model (kept with the inventory). */
export const ADDRESS_ATTRIBUTES = {
  Contract: ['address'],
  Currency: ['address'],
  Collection: [
    'contractAddress',
    'ownerAddress',
    'officialAddress',
    'creatorFeeAddress',
  ],
  Wallet: ['address'],
  AssetAsEthAccount: ['ownerAddress'],
  CollectionTradingData: ['contractAddress'],
  SeaportOrder: ['offerer', 'zone', 'exchangeAddress'],
  SeaportOrderAsset: ['token', 'recipient'],
  SeaportOrderHistory: [
    'contractAddress',
    'fromAddress',
    'toAddress',
    'exchangeAddress',
  ],
} as const;
