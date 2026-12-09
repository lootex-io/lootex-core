/**
 * Review 4 (B1, found by the e2e response guard in scenario 15): the operator
 * view of poller_dead_letter answered the stored error text, an ethers dump
 * (`errorArgs=…, code=CALL_EXCEPTION, version=abi/5.8.0`). The view now
 * answers a summary; the full redacted text stays in the table.
 */
import { summarizeDeadLetterError } from './order.controller';

const LIBRARY_DUMP =
  /\b(requestBody|serverError|requestMethod)=|\bcode=[A-Z_]{3,}\b|\bversion=(providers|abi|logger|address|bytes)\/\d|Request Arguments:|Docs: https:\/\/viem\.sh|Version: viem@|missing revert data in call exception|:\/\//;

describe('summarizeDeadLetterError', () => {
  it('keeps the first sentence and the error code of an ethers v5 error, drops the dump', () => {
    const stored =
      'chain read getOrderStatus failed: call revert exception [ See: https://links.ethers.org/v5-errors-CALL_EXCEPTION ] (method="getOrderStatus(bytes32)", data="0xdeadbeef", errorArgs=null, errorName=null, errorSignature=null, reason=null, code=CALL_EXCEPTION, version=abi/5.8.0)';
    const summary = summarizeDeadLetterError(stored);
    expect(summary).toBe('chain read getOrderStatus failed: call revert exception [CALL_EXCEPTION]');
    expect(summary).not.toMatch(LIBRARY_DUMP);
  });

  it('drops a viem error body and every URL', () => {
    const stored =
      'HTTP request failed.\n\nURL: https://rpc.example/key\nRequest body: {"method":"eth_call"}\n\nDocs: https://viem.sh/docs\nVersion: viem@2.21.0';
    const summary = summarizeDeadLetterError(stored);
    expect(summary).toBe('HTTP request failed.');
    expect(summary).not.toMatch(LIBRARY_DUMP);
  });

  it('passes null through', () => {
    expect(summarizeDeadLetterError(null)).toBeNull();
  });
});
