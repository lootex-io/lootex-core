/**
 * Review 5, GAP 2: every piece of our code that runs on attacker-controlled
 * text takes time linear in it, for inputs designed against its patterns
 * (test-support/linear-time.ts), up to 2 MB, although the request bounds
 * (request-bounds.ts) keep real inputs far smaller: the bounds are one
 * layer, linear code the other.
 *
 * Covered: the query-string parser, the request bounds themselves, the
 * query-field / stored-URL / trait-filter / safe-transform validators (run
 * through class-validator as the pipe runs them), the validation pipe with a
 * 1 MB key (and what it echoes), the exception filter's public message,
 * the keyword-search escaping, and the order shape check. The log redactor
 * has its own: core/log/v2-redact-linear-time.spec.ts; the client's
 * safe-url and order shape: apps/client/src/**\/gap2-linear-time.test.ts.
 */
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { BadRequestException } from '@nestjs/common';
import {
  ADVERSARIAL_INPUTS,
  LINEAR_SIZES,
  assertLinearTime,
} from '@/test-support/linear-time';
import { parseQueryString } from './query-string';
import {
  QueryAddress,
  QueryChainId,
  QueryPage,
  QueryText,
  QueryTextList,
  QueryUintString,
  QueryUuid,
} from './query-fields';
import { StoredUrlField, isStoredUrl } from './stored-url';
import { isTraitQuery, isTraitsQueryList, parseJsonQuery } from './query-shapes';
import { lowerCaseAddressList, lowerCaseString, parseBoolean } from './safe-transforms';
import {
  REFUSALS,
  bodyOverBounds,
  headersOverBounds,
  queryOverBounds,
} from './request-bounds';
import {
  ECHOED_KEY_MAX,
  RequestValidationPipe,
  VALIDATION_MESSAGES_MAX,
  VALIDATION_MESSAGE_MAX,
} from './request-validation.pipe';
import { looksUpstream, publicMessage } from '@/core/exception/redact';
import { errorResponseBody } from '@/core/exception/all-exception.filter';
import {
  collectionKeywordSearch,
  likeLiteral,
} from '@/api/v3/collection/collection-keyword-search';
import { checkOrderShape, ZERO_ADDRESS, ZERO_BYTES32 } from '@/core/order-shape/order-shape';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any;

const SHAPES = Object.entries(ADVERSARIAL_INPUTS);

class Probe {
  @QueryPage() page?: number;
  @QueryChainId() chainId?: string;
  @QueryText(1_000_000_000) text?: string;
  @QueryTextList({ commaSeparated: true, max: 1_000_000_000, maxItems: 1_000_000_000 }) list?: string[];
  @QueryAddress() address?: string;
  @QueryUintString() uint?: string;
  @QueryUuid() uuid?: string;
  @StoredUrlField('media') image?: string;
}

const validateProbe = (value: string) => {
  const probe = plainToInstance(Probe, {
    page: value,
    chainId: value,
    text: value,
    list: value,
    address: value,
    uint: value,
    uuid: value,
    image: value,
  });
  return validateSync(probe);
};

describe('GAP 2: validators and parsers take linear time', () => {
  for (const [shape, make] of SHAPES) {
    it(`query parser and bounds: ${shape}`, () => {
      assertLinearTime(`parseQueryString(${shape})`, (s) => parseQueryString(`k=${s}&${s}=1&${s}`), make);
      assertLinearTime(`queryOverBounds(${shape})`, (s) => queryOverBounds(s), make);
      assertLinearTime(`headersOverBounds(${shape})`, (s) => headersOverBounds(['x', s, s, 'y']), make);
      assertLinearTime(`bodyOverBounds(${shape})`, (s) => bodyOverBounds({ [s]: s, a: [s] }), make);
    });

    it(`field validators: ${shape}`, () => {
      assertLinearTime(`validate(${shape})`, validateProbe, make);
      assertLinearTime(`isStoredUrl(${shape})`, (s) => [isStoredUrl(s, 'link'), isStoredUrl(`https://${s}`, 'media')], make);
      assertLinearTime(
        `trait filters(${shape})`,
        (s) => [
          isTraitQuery(parseJsonQuery({ value: s })),
          isTraitsQueryList(parseJsonQuery({ value: `[{"traitType":"${s}","value":"x"}]` })),
        ],
        make,
      );
      assertLinearTime(
        `safe transforms(${shape})`,
        (s) => [
          lowerCaseString({ value: s, key: 'k' }),
          lowerCaseAddressList({ value: [s, s], key: 'k' }),
          (() => {
            try {
              return parseBoolean()({ value: s, key: 'k' });
            } catch {
              return undefined;
            }
          })(),
        ],
        make,
      );
    });

    it(`exception filter messages and keyword search: ${shape}`, () => {
      assertLinearTime(`publicMessage(${shape})`, (s) => [publicMessage(s, 400), looksUpstream(s.slice(0, 600))], make);
      assertLinearTime(
        `errorResponseBody(${shape})`,
        (s) => errorResponseBody(new BadRequestException([s, s, `property ${s} should not exist`]), 'id'),
        make,
      );
      assertLinearTime(`likeLiteral(${shape})`, (s) => [likeLiteral(s), collectionKeywordSearch([s, s])], make);
    });

    it(`order shape check: ${shape}`, () => {
      assertLinearTime(
        `checkOrderShape(${shape})`,
        (s) => {
          const item = { itemType: 2, token: s, identifierOrCriteria: s, startAmount: s, endAmount: s, recipient: s };
          for (const order of [
            { offerer: s, zone: s, zoneHash: s, conduitKey: s, orderType: s, startTime: s, endTime: s, offer: [item], consideration: [item], totalOriginalConsiderationItems: s, salt: s, counter: s },
            {
              offerer: `0x${'1'.repeat(40)}`,
              zone: ZERO_ADDRESS,
              zoneHash: ZERO_BYTES32,
              conduitKey: ZERO_BYTES32,
              orderType: 1,
              startTime: '1',
              endTime: '2',
              offer: [{ ...item, token: `0x${'2'.repeat(40)}`, identifierOrCriteria: s }],
              consideration: [{ ...item, startAmount: s }],
              totalOriginalConsiderationItems: 1,
            },
          ]) {
            const result = checkOrderShape(order, { now: 1 });
            // never throws; a refusal's reason is what the filter may echo (publicMessage cuts it)
            expect(typeof result.ok).toBe('boolean');
          }
        },
        make,
      );
    });
  }
});

describe('GAP 2: the validation pipe on a 1 MB key', () => {
  class SignIn {
    @QueryText() address?: string;
  }
  const pipe = new RequestValidationPipe();
  const run = async (body: Record<string, unknown>) => {
    try {
      await pipe.transform(body, { type: 'body', metatype: SignIn });
      return undefined;
    } catch (e) {
      return (e as BadRequestException).getResponse() as { message: string[] };
    }
  };

  it('echoes at most a few dozen characters of a key, a few messages, in linear time', async () => {
    const key = ADVERSARIAL_INPUTS['dotted words (a.a.a.)'](1024 * 1024);
    const response = await run({ address: 'x', [key]: 1 });
    expect(response?.message.length).toBe(1);
    expect(response?.message[0]).toBe(`property ${key.slice(0, ECHOED_KEY_MAX)}… should not exist`);
    const many = { address: 'x', ...Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`k${i}${'x'.repeat(500)}`, i])) };
    const answer = await run(many);
    expect(answer?.message.length).toBe(VALIDATION_MESSAGES_MAX);
    for (const message of answer?.message ?? []) {
      expect(message.length).toBeLessThanOrEqual(VALIDATION_MESSAGE_MAX + 1);
    }
    // and in time: the same 1 MB key, timed through the pipe
    const timings: number[] = [];
    for (const size of LINEAR_SIZES) {
      const k = ADVERSARIAL_INPUTS['dotted words (a.a.a.)'](size);
      const start = Date.now();
      await run({ address: 'x', [k]: 1 });
      timings.push(Date.now() - start);
    }
    expect(timings[timings.length - 1]).toBeLessThan(1_000);
  });
});

describe('GAP 2: request bounds', () => {
  it('refuse what is over a bound, with constant bodies', () => {
    expect(queryOverBounds('a=1&b=2')).toBeUndefined();
    expect(queryOverBounds(`${'k'.repeat(200)}=1`)).toBe('query key');
    // review 6, X20: one value may be as long as the whole query (12 KB)
    expect(queryOverBounds(`k=${'v'.repeat(5000)}`)).toBeUndefined();
    // over it the query itself is over its bound (refused as `query length`)
    expect(queryOverBounds(`k=${'v'.repeat(12 * 1024)}`)).toBeDefined();
    expect(queryOverBounds(Array.from({ length: 300 }, (_, i) => `k${i}=1`).join('&'))).toBe('query pairs');
    expect(queryOverBounds('z=1&'.repeat(4000))).toBe('query length');
    // what the client SDK sends: a 100-token-id list of uint256s
    const ids = Array.from({ length: 100 }, (_, i) => `tokenIds%5B${i}%5D=${'9'.repeat(78)}`).join('&');
    expect(queryOverBounds(`${ids}&page=1&limit=100&chainId=1868`)).toBeUndefined();

    expect(headersOverBounds(['host', 'x', 'cookie', 'c'.repeat(4000)])).toBeUndefined();
    expect(headersOverBounds(['x', 'h'.repeat(9000)])).toBe('header value');
    expect(headersOverBounds(Array.from({ length: 40 }, (_, i) => [`x-${i}`, 'h'.repeat(500)]).flat())).toBe('headers total');
    expect(headersOverBounds(Array.from({ length: 101 }, (_, i) => [`x-${i}`, '1']).flat())).toBe('header count');

    expect(bodyOverBounds({ a: 1, b: [1, 2, { c: 'x' }] })).toBeUndefined();
    expect(bodyOverBounds({ [`${'k'.repeat(65)}`]: 1 })).toBe('body key');
    expect(bodyOverBounds({ a: 'x'.repeat(20_000) })).toBe('body string');
    expect(bodyOverBounds(JSON.parse(`${'['.repeat(100_000)}${']'.repeat(100_000)}`))).toBe('body depth');
    expect(bodyOverBounds(Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`k${i}`, i])))).toBe('body nodes');
    // a 50-order bulk list (the largest legitimate body) passes
    const order = {
      parameters: {
        offerer: `0x${'1'.repeat(40)}`,
        offer: [{ itemType: 2, token: `0x${'2'.repeat(40)}`, identifierOrCriteria: '9'.repeat(78), startAmount: '1', endAmount: '1' }],
        consideration: Array.from({ length: 3 }, () => ({ itemType: 0, token: ZERO_ADDRESS, identifierOrCriteria: '0', startAmount: '9'.repeat(30), endAmount: '9'.repeat(30), recipient: `0x${'3'.repeat(40)}` })),
      },
      signature: `0x${'ab'.repeat(260)}`,
    };
    const bulk = Array.from({ length: 50 }, () => order);
    expect(bodyOverBounds(bulk)).toBeUndefined();
    expect(JSON.stringify(bulk).length).toBeLessThan(256 * 1024 / 2);

    for (const refusal of Object.values(REFUSALS)) {
      expect(refusal.body.length).toBeLessThan(200);
      expect(JSON.parse(refusal.body).statusCode).toBe(refusal.status);
    }
  });
});

describe('GAP 2: the query parser within the length bound', () => {
  // over REQUEST_BOUNDS.queryChars it does not parse at all; inside, it must
  // be linear too (Express runs it before any middleware)
  for (const [shape, make] of SHAPES) {
    it(shape, () => {
      assertLinearTime(
        `parseQueryString(${shape})`,
        (s) => [parseQueryString(s), parseQueryString(`k=${s}`), parseQueryString(`${s}=1`), parseQueryString(s.split('').join('&'))],
        make,
        { sizes: [1024, 4 * 1024, 12 * 1024], fixedMs: 20, perMbMs: 2000 },
      );
    });
  }
  it('many repeated keys and list positions', () => {
    for (const unit of ['a=1&', 'a[]=1&', 'a[0][0]=1&', 'a[1000]=1&', 'a[0]=1&a=2&']) {
      assertLinearTime(`parseQueryString(${unit})`, (s) => parseQueryString(s), (n) => unit.repeat(Math.floor(n / unit.length)), {
        sizes: [1024, 4 * 1024, 12 * 1024],
        fixedMs: 20,
        perMbMs: 2000,
      });
    }
  });
});
