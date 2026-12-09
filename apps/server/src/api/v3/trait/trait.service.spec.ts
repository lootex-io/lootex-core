import { literal } from 'sequelize';
import { decimalOfTextSql } from '@/core/dao/castable';
import { TraitService } from './trait.service';
import { TraitQuery } from '@/api/v3/trait/trait.interface';

// getParameter / getTraitLiteral only build query fragments, no database needed
describe('TraitService', () => {
  const service = new TraitService(null, null, null);

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getParameter', () => {
    const stringType1 = 'Attribute';
    const stringType2 = 'Type';
    const stringValue1 = ['Purple Hair', 'Eye Patch'];
    const stringValue2 = ['Male'];

    const numberType1 = 'Number';
    const numberType2 = 'Rank';
    const numberValue1: [number, number] = [1, 500];
    const numberValue2: [number, number] = [100, 500];
    const [val1Min, val1Max] = numberValue1;
    const [val2Min, val2Max] = numberValue2;

    it('should get string object', () => {
      const traits: TraitQuery = {
        stringTraits: {
          [stringType1]: stringValue1,
          [stringType2]: stringValue2,
        },
      };

      const result = service.getParameter(traits);
      expect(result).toMatchObject({
        stringTraitKey0: stringType1,
        stringTraitValue0: stringValue1,
        stringTraitKey1: stringType2,
        stringTraitValue1: stringValue2,
      });
    });

    it('should get number object', () => {
      const traits: TraitQuery = {
        numberTraits: {
          [numberType1]: numberValue1,
          [numberType2]: numberValue2,
        },
      };

      const result = service.getParameter(traits);
      expect(result).toMatchObject({
        numberTraitKey0: numberType1,
        numberTraitKey1: numberType2,
        numberTraitMin0: val1Min,
        numberTraitMax0: val1Max,
        numberTraitMin1: val2Min,
        numberTraitMax1: val2Max,
      });
    });

    it('should get string and number object', () => {
      const traits: TraitQuery = {
        stringTraits: {
          [stringType1]: stringValue1,
          [stringType2]: stringValue2,
        },
        numberTraits: {
          [numberType1]: numberValue1,
          [numberType2]: numberValue2,
        },
      };

      const result = service.getParameter(traits);
      expect(result).toMatchObject({
        stringTraitKey0: stringType1,
        stringTraitValue0: stringValue1,
        stringTraitKey1: stringType2,
        stringTraitValue1: stringValue2,
        numberTraitKey0: numberType1,
        numberTraitKey1: numberType2,
        numberTraitMin0: val1Min,
        numberTraitMax0: val1Max,
        numberTraitMin1: val2Min,
        numberTraitMax1: val2Max,
      });
    });
  });

  describe('getTraitLiteral', () => {
    const stringType1 = 'Attribute';
    const stringType2 = 'Type';
    const stringValue1 = ['Purple Hair', 'Eye Patch'];
    const stringValue2 = ['Male'];

    const numberType1 = 'Number';
    const numberType2 = 'Rank';
    const numberValue1: [number, number] = [1, 500];
    const numberValue2: [number, number] = [100, 500];

    const traitSQL = `with asset_trait as (
          select a.id,
          attr->>'traitType' as traitType,
          attr->>'displayType' as displayType,
          attr->>'value' as value
          from asset a
          cross join jsonb_array_elements(traits) as attr
          join contract c on a.contract_id = c.id
          where c.address = :contractAddress
          and c.chain_id = :chainId
        ), number_traits as (
          select id, traitType, displayType, ${decimalOfTextSql('value', 'NUMERIC')} AS value
          from asset_trait
          where displayType = ANY('{number,boost_number}')
        ), string_traits as (
          select * from asset_trait
          where NOT displayType = ANY('{number,boost_number}')
        )
        `;

    it('should get string SQL', () => {
      const traits: TraitQuery = {
        stringTraits: {
          [stringType1]: stringValue1,
          [stringType2]: stringValue2,
        },
      };

      const result = service.getTraitLiteral(traits);

      expect(result).toStrictEqual(
        literal(`
      (
        ${traitSQL}
            select id from string_traits
            where traitType = :stringTraitKey0
            and value in (:stringTraitValue0) intersect
            select id from string_traits
            where traitType = :stringTraitKey1
            and value in (:stringTraitValue1)
      )
      `),
      );
    });

    it('should get number SQL', () => {
      const traits: TraitQuery = {
        numberTraits: {
          [numberType1]: numberValue1,
          [numberType2]: numberValue2,
        },
      };

      const result = service.getTraitLiteral(traits);

      expect(result).toStrictEqual(
        literal(`
      (
        ${traitSQL}
            select id from number_traits
            where traitType = :numberTraitKey0
            and value between :numberTraitMin0 and :numberTraitMax0 intersect
            select id from number_traits
            where traitType = :numberTraitKey1
            and value between :numberTraitMin1 and :numberTraitMax1
      )
      `),
      );
    });

    it('should get string and number SQL', () => {
      const traits: TraitQuery = {
        stringTraits: {
          [stringType1]: stringValue1,
          [stringType2]: stringValue2,
        },
        numberTraits: {
          [numberType1]: numberValue1,
          [numberType2]: numberValue2,
        },
      };

      const result = service.getTraitLiteral(traits);

      expect(result).toStrictEqual(
        literal(`
      (
        ${traitSQL}
            select id from string_traits
            where traitType = :stringTraitKey0
            and value in (:stringTraitValue0) intersect
            select id from string_traits
            where traitType = :stringTraitKey1
            and value in (:stringTraitValue1) intersect
            select id from number_traits
            where traitType = :numberTraitKey0
            and value between :numberTraitMin0 and :numberTraitMax0 intersect
            select id from number_traits
            where traitType = :numberTraitKey1
            and value between :numberTraitMin1 and :numberTraitMax1
      )
      `),
      );
    });
  });
});
