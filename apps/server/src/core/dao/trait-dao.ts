import { Injectable, Logger } from '@nestjs/common';
import { Op } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { AssetTraits, Collection } from '@/model/entities';

import { InjectModel } from '@nestjs/sequelize';
import { ThirdPartyAttribute } from '@/api/v3/trait/trait.interface';
import { capText, capTraits, METADATA_LIMITS } from './metadata-limits';

@Injectable()
export class TraitDao {
  protected readonly logger = new Logger(TraitDao.name);

  constructor(
    private readonly sequelizeInstance: Sequelize,

    @InjectModel(AssetTraits)
    private readonly assetTraitsRepository: typeof AssetTraits,

    @InjectModel(Collection)
    private readonly collectionRepository: typeof Collection,
  ) {}

  async updateAssetsTraits(
    assets: {
      assetId: string;
      collectionId: string;
      traits: ThirdPartyAttribute[];
    }[],
  ) {
    this.logger.debug(`update asset traits of ${assets.length} asset(s)`);
    const assetTraitsCreate: {
      assetId: string;
      collectionId: string;
      traitType: string;
      displayType: string;
      value: string;
    }[] = [];

    // TODO: promise.all to concurrency
    assets.map((asset) => {
      // U6: at most METADATA_LIMITS.traits rows per asset, each field bounded
      const rowsBefore = assetTraitsCreate.length;
      const room = () =>
        assetTraitsCreate.length - rowsBefore < METADATA_LIMITS.traits;
      (Array.isArray(asset.traits) ? asset.traits : [])
        .slice(0, METADATA_LIMITS.traits)
        .filter((trait) => trait && typeof trait === 'object')
        .map((trait) => {
        const haveTraitType = Object.keys(trait).some(
          (key) => key === 'trait_type' || key === 'traitType',
        );
        const haveDisplayType = Object.keys(trait).some(
          (key) => key === 'display_type' || key === 'displayType',
        );
        const haveValue = Object.keys(trait).some((key) => key === 'value');
        const traitType = capText(trait.trait_type, METADATA_LIMITS.traitText) ?? '';
        const displayType = capText(trait.display_type, METADATA_LIMITS.traitText) ?? '';
        const value = capText(trait.value, METADATA_LIMITS.traitText) ?? '';
        if (!haveTraitType && !haveDisplayType && !haveValue) {
          for (const [key, value] of Object.entries(trait)) {
            if (!room()) break;
            assetTraitsCreate.push({
              assetId: asset.assetId,
              collectionId: asset.collectionId,
              traitType: capText(key, METADATA_LIMITS.traitText) ?? '',
              displayType: '',
              value: capText(value, METADATA_LIMITS.traitText) ?? '',
            });
          }
        }
        if (!room()) return;

        assetTraitsCreate.push({
          assetId: asset.assetId,
          collectionId: asset.collectionId,
          traitType,
          displayType,
          value,
        });
      });
    });

    // TODO: promise.all to concurrency, and delete old asset traits need change to update
    try {
      await this.sequelizeInstance.transaction(async (transaction) => {
        await this.assetTraitsRepository.destroy({
          where: {
            assetId: {
              [Op.in]: assets.map((asset) => asset.assetId),
            },
          },
          transaction,
        });

        await this.assetTraitsRepository.bulkCreate(assetTraitsCreate, {
          transaction,
        });
      });
    } catch (error) {
      this.logger.error(error);
    }
  }

  normalizeTraits(traits: any): ThirdPartyAttribute[] {
    if (traits === null) {
      return [];
    }

    const traitsType = typeof traits;
    let parsedTraits: ThirdPartyAttribute[] = [];

    switch (traitsType) {
      case 'string':
        try {
          parsedTraits = JSON.parse(traits);

          if (Array.isArray(parsedTraits)) {
            // if key no trait_type, add trait_type
            parsedTraits = parsedTraits.slice(0, METADATA_LIMITS.traits).map((trait) => {
              const haveTraitType = Object.keys(trait).some(
                (key) => key === 'trait_type' || key === 'traitType',
              );
              const haveDisplayType = Object.keys(trait).some(
                (key) => key === 'display_type' || key === 'displayType',
              );
              const haveValue = Object.keys(trait).some(
                (key) => key === 'value',
              );
              const traitType = trait.trait_type ? trait.trait_type : '';
              const displayType = trait.display_type ? trait.display_type : '';
              const value = trait.value ? trait.value : '';
              if (!haveTraitType && !haveValue) {
                // [{"id": "1499486589898170373","author": "@anfer37288944","signer": "0x6E3eb8BDCfBcC8043B4AB0E05C5cd3E4c7AD3DEC",
                // to this =>
                // [{traitType: 'id', value: '1499486589898170373'}, {traitType: 'author', value: '@anfer37288944'}, {traitType: 'signer', value: '0x6E3eb8BDCfBcC8043B4AB0E05C5cd3E4c7AD3DEC'}]
                return {
                  trait_type: Object.keys(trait)[0],
                  display_type: '',
                  value: Object.values(trait)[0],
                };
              } else {
                return {
                  trait_type: traitType,
                  display_type: displayType,
                  value,
                };
              }
            });
          } else {
            // {"tld": "hodl","type": "SECOND_LEVEL_DOMAIN"}
            // to this =>
            // [{traitType: 'tld', value: 'hodl'}, {traitType: 'type', value: 'SECOND_LEVEL_DOMAIN'}]
            parsedTraits = Object.entries(parsedTraits)
              .slice(0, METADATA_LIMITS.traits)
              .map(([key, value]) => ({
              trait_type: key,
              display_type: '',
              value: value as string,
            }));
          }
        } catch (error) {
          parsedTraits = [{ trait_type: '', display_type: '', value: traits }];
        }
        break;
      case 'object':
        try {
          if (Array.isArray(traits)) {
            // if key no trait_type, add trait_type
            parsedTraits = traits.slice(0, METADATA_LIMITS.traits).map((trait) => {
              if (!trait) {
                return { trait_type: '', display_type: '', value: '' };
              }
              const haveTraitType = Object.keys(trait).some(
                (key) => key === 'trait_type' || key === 'traitType',
              );
              const haveDisplayType = Object.keys(trait).some(
                (key) => key === 'display_type' || key === 'displayType',
              );
              const haveValue = Object.keys(trait).some(
                (key) => key === 'value',
              );
              const traitType = trait.trait_type ? trait.trait_type : '';
              const displayType = trait.display_type ? trait.display_type : '';
              const value = trait.value ? trait.value : '';
              if (!haveTraitType && !haveValue) {
                // [{"id": "1499486589898170373","author": "@anfer37288944","signer": "0x6E3eb8BDCfBcC8043B4AB0E05C5cd3E4c7AD3DEC",
                // to this =>
                // [{traitType: 'id', value: '1499486589898170373'}, {traitType: 'author', value: '@anfer37288944'}, {traitType: 'signer', value: '0x6E3eb8BDCfBcC8043B4AB0E05C5cd3E4c7AD3DEC'}]
                return {
                  trait_type: Object.keys(trait)[0],
                  display_type: '',
                  value: Object.values(trait)[0],
                };
              } else {
                return {
                  trait_type: traitType,
                  display_type: displayType,
                  value,
                };
              }
            });
          } else {
            // {"tld": "hodl","type": "SECOND_LEVEL_DOMAIN"}
            // to this =>
            // [{traitType: 'tld', value: 'hodl'}, {traitType: 'type', value: 'SECOND_LEVEL_DOMAIN'}]
            parsedTraits = Object.entries(traits)
              .slice(0, METADATA_LIMITS.traits)
              .map(([key, value]) => ({
              trait_type: key,
              display_type: '',
              value: value as any as string,
            }));
          }
        } catch (error) {
          parsedTraits = [{ trait_type: '', display_type: '', value: traits }];
        }

        break;
      default:
        parsedTraits = [{ trait_type: '', display_type: '', value: traits }];
        break;
    }

    // U6: bounded in number and length, whatever the metadata says
    return capTraits(Array.isArray(parsedTraits) ? parsedTraits : []);
  }

  async getAssetTraitCount(assetId) {
    return this.assetTraitsRepository.count({
      where: {
        assetId,
      },
    });
  }
}
