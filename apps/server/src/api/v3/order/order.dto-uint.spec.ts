/**
 * Review 3, T8: POST orders accepted a counter "-0" / "+0" (@IsNumberString),
 * which Seaport reads as 0 but CounterIncremented's cancel skipped. counter is
 * the canonical unsigned decimal below 2^256; salt a uint256 (decimal, or 0x
 * and 1-64 hex digits as the client sends it).
 */
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateOrderDTO } from './order.dto';

const errorsFor = async (field: 'counter' | 'salt', value: unknown) => {
  const dto = plainToInstance(CreateOrderDTO, { [field]: value });
  const errors = await validate(dto);
  return errors.filter((e) => e.property === field);
};

const MAX = ((1n << 256n) - 1n).toString();

describe('T8: counter and salt of POST orders', () => {
  it.each([['-0'], ['+0'], ['00'], ['01'], [' 1'], ['1 '], ['1e3'], ['0x1'], ['1.0'], [''], [(BigInt(MAX) + 1n).toString()], [0], [null]])(
    'counter %j is refused',
    async (value) => {
      expect(await errorsFor('counter', value)).not.toEqual([]);
    },
  );

  it.each([['0'], ['1'], ['42'], [MAX]])('counter %j is accepted', async (value) => {
    expect(await errorsFor('counter', value)).toEqual([]);
  });

  it.each([['-1'], ['+1'], ['01'], ['0x'], [`0x${'f'.repeat(65)}`], ['0xg1'], ['1e3'], [''], [(BigInt(MAX) + 1n).toString()]])(
    'salt %j is refused',
    async (value) => {
      expect(await errorsFor('salt', value)).not.toEqual([]);
    },
  );

  it.each([['0'], ['123'], [MAX], [`0x${'0'.repeat(48)}${'ab'.repeat(8)}`], ['0x1f']])(
    'salt %j is accepted',
    async (value) => {
      expect(await errorsFor('salt', value)).toEqual([]);
    },
  );
});
