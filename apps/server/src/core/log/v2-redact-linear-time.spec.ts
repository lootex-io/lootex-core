/**
 * Review 5, V2 (HIGH): the log redactor runs on attacker-controlled text (a
 * whitelist error names the request's JSON key; a URL, a header, a query
 * value end up in a log line). Its URL pattern was quadratic: a ~1 MB key of
 * `a.a.a.…` blocked the API's event loop for minutes, and the text went
 * through it up to four times (exception filter, AppLogger, pino hook, sink).
 *
 * Every entry point of the redactor must take time linear in its input, for
 * every input of test-support/linear-time.ts (designed against each of its
 * patterns), up to 2 MB.
 *
 * RED (before the fix): "dotted words" fails at the first size over budget
 * (see $R5/red/V2-red.txt).
 */
import { ADVERSARIAL_INPUTS, assertLinearTime } from '@/test-support/linear-time';
import {
  redactForLog,
  redactLine,
  redactText,
  setSecretSourceForTests,
} from './redact';
import { errorResponseBody, logDetail } from '@/core/exception/all-exception.filter';
import { BadRequestException } from '@nestjs/common';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any;

describe('V2: the log redactor takes linear time on any input', () => {
  beforeAll(() => {
    setSecretSourceForTests(() => [
      'http://rpc-proxy:8545/api/SECRETKEY0123abc',
      'SECRETKEY0123abc',
      'pg-pass-12345',
    ]);
  });
  afterAll(() => setSecretSourceForTests());

  for (const [shape, make] of Object.entries(ADVERSARIAL_INPUTS)) {
    it(`redactText / redactLine / redactForLog: ${shape}`, () => {
      assertLinearTime(`redactText(${shape})`, redactText, make);
      assertLinearTime(`redactLine(${shape})`, (s) => redactLine(`{"level":40,"msg":${JSON.stringify(s)}}\n`), make);
      assertLinearTime(`redactForLog(${shape})`, (s) => redactForLog({ msg: s, [s.slice(0, 1000)]: 1 }), make);
    });
  }

  it('the exception filter: a whitelist error naming a 1 MB key', () => {
    const make = ADVERSARIAL_INPUTS['dotted words (a.a.a.)'];
    assertLinearTime(
      'filter',
      (key) => {
        const e = new BadRequestException([`property ${key} should not exist`]);
        const body = errorResponseBody(e, 'id');
        expect(JSON.stringify(body).length).toBeLessThan(2000);
        logDetail(e);
      },
      make,
    );
  });
});
