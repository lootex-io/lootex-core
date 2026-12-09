import * as fs from 'fs';
import * as path from 'path';

declare const describe: any, it: any, expect: any;

/**
 * Review 6 X2 guard (class "every chain read that decides order state is
 * pinned"). The pinned read helpers of OrderStateService
 * (core/order-state/read-at.ts) take the block a read must be valid for as
 * a REQUIRED argument; this test makes sure nothing reads the chain around
 * them: a raw `ownerOf` / `balanceOf` / `isApprovedForAll` / `getCounter` /
 * `getOrderStatus` call (a contract method call, or the method name handed
 * to an eth_call / multicall helper), or a call to the unpinned `native*`
 * readers of the RPC / gateway clients, anywhere in src outside the
 * reviewed places below fails the unit suite.
 *
 * Each exemption says why that read decides no order state; one that no
 * longer matches a line fails too (no stale exemption).
 *
 * First run (2026-12-08, recorded in
 * verification/evidence/2026-12-08-review-fixes-6/notes/WA.md): besides
 * the exempted places it found `OrderService.getOrderOffererAmount`
 * (gateway nativeGetOwnerOf / nativeGetBalanceOf, unpinned; no caller: deleted)
 * and - before this round's change - `OrderService.assertOffererHoldsOfferedNfts`
 * (gateway, unpinned creation-time ownership check: now
 * OrderStateService.getErc721OwnerAt / getErc1155BalanceAt at the observed
 * block).
 */
const SRC = path.resolve(__dirname, '../..');
const METHODS = 'ownerOf|balanceOf|isApprovedForAll|getCounter|getOrderStatus';
const RAW_METHOD_CALL = new RegExp(`\\.(${METHODS})\\(`);
// the method name handed to an eth_call / multicall helper (not an ABI entry `name: '...'`)
const RAW_METHOD_NAME = new RegExp(`(?<!name:\\s*)['"](${METHODS})['"]`);
const UNPINNED_READER = /\b(nativeGetOwnerOf|nativeGetBalanceOf|nativeGetERC20BalanceOf|nativeGetERC20Allowance|nativeGetERC721IsApprovedForAll|nativeGetERC1155IsApprovedForAll)\(/;

/** file (relative to src) -> lines allowed, and why */
const EXEMPT: { file: string; line: RegExp; why: string }[] = [
  {
    file: 'core/order-state/order-state.service.ts',
    line: /./,
    why: 'the pinned read helpers themselves (callAt / readChain / get*At): every decision read goes through them with a required block',
  },
  {
    file: 'core/third-party-api/rpc/rpc.service.ts',
    line: /./,
    why: 'the generic RPC client (asset import, metadata, multicall); its readers are allowed only where listed below',
  },
  {
    file: 'core/third-party-api/gateway/gateway.service.ts',
    line: /./,
    why: 'thin wrappers of the RPC client; their callers are checked by this test',
  },
  {
    file: 'core/third-party-api/rpc/constants.ts',
    line: /OWNEROF = 'ownerOf'/,
    why: 'the multicall method enum',
  },
  {
    file: 'microservice/event-poller-nft-transfer/event-poller-nft-transfer.service.ts',
    line: /method: 'ownerOf'/,
    why: "whitelist range sync multicall: writes an owner row only where none exists (a token it just imported); an existing row is re-read through the pinned AssetDao.syncOwnershipFromChain; decides no order state",
  },
  {
    file: 'scripts/backfill_smart.ts',
    line: /rpcService\.ownerOf\(/,
    why: 'builds multicall data; the answer only selects which tokens to resync, through the pinned AssetDao.syncOwnershipFromChain',
  },
  {
    file: 'api/v3/contract/contract.service.ts',
    line: /gatewayService\.nativeGetOwnerOf\(/,
    why: "contract import: the owner shown on an imported asset; decides no order state (listings are re-derived by the pinned paths)",
  },
];

const sources = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'test-support' ? [] : sources(full);
    return /\.ts$/.test(entry.name) && !/\.(spec|dbtest)\.ts$/.test(entry.name) ? [full] : [];
  });

const findings = () => {
  const found: { file: string; line: number; text: string; exempt?: (typeof EXEMPT)[number] }[] = [];
  for (const full of sources(SRC)) {
    const file = path.relative(SRC, full).split(path.sep).join('/');
    fs.readFileSync(full, 'utf8')
      .split('\n')
      .forEach((text, i) => {
        const code = text.trim();
        if (code.startsWith('//') || code.startsWith('*') || code.startsWith('/*')) return;
        if (!RAW_METHOD_CALL.test(text) && !RAW_METHOD_NAME.test(text) && !UNPINNED_READER.test(text)) return;
        const exempt = EXEMPT.find((e) => e.file === file && e.line.test(text));
        found.push({ file, line: i + 1, text: code, exempt });
      });
  }
  return found;
};

describe('X2: every chain read that decides order state goes through the pinned helpers', () => {
  it('no raw ownerOf / balanceOf / isApprovedForAll / getCounter / getOrderStatus read outside them', () => {
    const unpinned = findings()
      .filter((f) => !f.exempt)
      .map((f) => `${f.file}:${f.line} ${f.text}`);
    expect(unpinned).toEqual([]);
  });

  it('every exemption still matches a line (no stale exemption)', () => {
    const used = new Set(findings().map((f) => f.exempt).filter(Boolean));
    expect(EXEMPT.filter((e) => !used.has(e)).map((e) => `${e.file} ${e.line}`)).toEqual([]);
  });

  it('the guard sees each shape it is about', () => {
    for (const line of [
      'const o = await contract.ownerOf(tokenId);',
      "this.call(chainId, token, ABI, 'balanceOf', [a])",
      'await this.gatewayService.nativeGetOwnerOf(chainId, c, id)',
    ]) {
      expect(RAW_METHOD_CALL.test(line) || RAW_METHOD_NAME.test(line) || UNPINNED_READER.test(line)).toBe(true);
    }
    expect(RAW_METHOD_NAME.test("    name: 'ownerOf',")).toBe(false);
  });
});
