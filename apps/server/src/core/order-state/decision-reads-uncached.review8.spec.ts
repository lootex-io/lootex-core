import * as path from 'path';
import * as ts from 'typescript';
import { loadProgram } from '@/test-support/handler-writes';

declare const describe: any, it: any, expect: any;

/**
 * Review 8, class B (Z4): a decision read includes an AUTHORISATION read.
 * Extends the review 6 X2 pinned-read guard (chain-reads.guard.review6.spec.ts:
 * no raw chain read decides order state) with the cache half: nothing
 * reachable from a state decision or from an authorisation check may answer
 * from a cache.
 *
 * Static call graph over the server's sources with the TypeScript type
 * checker (the program of test-support/handler-writes.ts): from every ROOT
 * below it follows calls to methods of `this`, injected services, local
 * variables, base classes, free functions and functions passed by reference,
 * without depth limit. A SINK is
 *   - a call to a method decorated with `@Cacheable`, `@CacheOrQueue` or
 *     `@WaitAndCache` (the answer may be up to its TTL old), or
 *   - a read of the response cache: `ResponseCacheService.getCache`
 *     (its delCache / delByPattern are invalidation, not a read).
 * The walk stops at a sink (what the caller gets is the cached answer).
 *
 * Each exemption says why that cached answer decides nothing; one that no
 * longer matches a hit fails too (no stale exemption). A root that no longer
 * exists fails (a renamed check must be listed again).
 *
 * First run (2026-12-08, review 8, notes W4.md): on the code as found, 1 hit
 * from the authorisation roots: CollectionDao.isAccountContractOwner /
 * readContractOwner / CollectionService.isAccountIsCollectionOwner ->
 * GatewayService.getContractOwnerOnChain -> RpcService.getContractOwner
 * (@Cacheable 300 s): fixed (RpcService.getContractOwner uncached; the
 * cached owner for display is CollectionDao.getContractOwner, reached by no
 * root). Further hits and their verdicts: the EXEMPT list below and W4.md.
 */
const SRC = path.resolve(__dirname, '../..');

type Root = { root: string; why: string };

/**
 * (a) Authorisation checks: every function whose answer lets a caller
 * identity (session, wallet, signature, operator token, origin) act, or gates
 * a write by it.
 */
// POST assets/syncCollection decides its permission with
// CollectionDao.isAccountContractOwner (a root); what it does once allowed (the
// metadata import) is an action, not the check. POST assets/fetch acts for the
// session's own wallets: its check is AuthJwtGuard (a root).
const AUTHORISATION_ROOTS: Root[] = [
  { root: 'CollectionDao.isAccountContractOwner', why: 'contract owner() check: PUT collections/:slug, POST assets/syncCollection' },
  { root: 'CollectionDao.readContractOwner', why: 'the owner() read of that check' },
  { root: 'CollectionService.isAccountIsCollectionOwner', why: 'PUT collections/:slug owner check' },
  { root: 'AccountController.updateProfile', why: 'PUT accounts/profile: edits the signed-in account' },
  { root: 'OrderService.disableOrder', why: "PUT orders/disable: only the caller's own wallets' orders (inline offerer check)" },
  { root: 'AuthJwtGuard.canActivate', why: 'session guard' },
  { root: 'AuthJwtGuardOptional.canActivate', why: 'optional session guard' },
  { root: 'OperatorTokenGuard.canActivate', why: 'operator endpoints' },
  { root: 'isOperatorToken', why: 'operator token comparison' },
  { root: 'BotDetectionGuard.canActivate', why: 'request gate' },
  { root: 'AppThrottlerGuard.canActivate', why: 'request gate (rate limit by caller)' },
  { root: 'originGuardMiddleware', why: 'origin (CSRF) gate for cookie-authenticated writes' },
  { root: 'AuthService.verifyOneTimeChallengeEth', why: 'sign-in: who the caller is' },
  { root: 'AuthService.verifyChallengeSignatureErc1271', why: 'sign-in of a smart account (ERC-1271 on chain)' },
  { root: 'AuthService.handleSignInEth', why: 'sign-in' },
  { root: 'OrderService.verifySignature', why: 'POST orders: the offerer signed it' },
  { root: 'OrderService.isOrderSignerEqualOfferer', why: 'POST orders: the signer is the offerer' },
  { root: 'OrderService.getSAIsValidSignatureByRpc', why: 'POST orders: smart account signature (ERC-1271)' },
  { root: 'OrderService.isValidateSeaportOrdersSignature', why: 'order signature check' },
];

/** (b) State decisions: what decides order state / ownership / admission. */
const DECISION_ROOTS: Root[] = [
  { root: 'OrderStateService.*', why: 'the only writer of order status and its re-derivations' },
  { root: 'AssetDao.syncOwnershipFromChain', why: 'derived ownership rows (pinned read)' },
  { root: 'EventPollerService.*', why: 'the Seaport event poller: applies fills / cancels / counters' },
  { root: 'EventPollerNftTransferService.*', why: 'the NFT transfer poller: ownership rows and the listings they invalidate' },
  { root: 'OrderService.syncSeaportOrderByTxHash', why: 'GET orders/sync: applies the Seaport events of a transaction' },
  { root: 'OrderService.checkOrderBeforeStoring', why: 'POST orders admission: decides the stored state' },
];

const CACHED_DECORATORS = new Set(['Cacheable', 'CacheOrQueue', 'WaitAndCache']);
const CACHE_READS = new Set(['ResponseCacheService.getCache']);

/**
 * Allowed cached answers below a STATE DECISION root, only on the asset
 * import path (`via`), each with why it decides nothing a cache could make
 * wrong. Never below an authorisation root: no exemption applies there.
 */
const ASSET_IMPORT = /AssetDao\.(syncAssetOnChain|syncAssetByNft)\b/;
const EXEMPT: { via: RegExp; sink: string; why: string }[] = [
  {
    via: ASSET_IMPORT,
    sink: 'AssetDao._findCacheBlockChain (@Cacheable)',
    why: 'the blockchain row of the configured chain (id -> short name): static configuration',
  },
  {
    via: ASSET_IMPORT,
    sink: 'AssetDao._findCacheContract (@Cacheable)',
    why: 'find-or-create of the contract row: only its id / address are used, which never change',
  },
  {
    via: ASSET_IMPORT,
    sink: 'AssetDao._findCacheCollection (@Cacheable)',
    why: 'find-or-create of the collection row: its id; its ownerAddress only decides whether the DISPLAY owner is rewritten',
  },
  {
    via: ASSET_IMPORT,
    sink: 'RpcService.getContractInfo (@Cacheable)',
    why: "a deployed contract's ERC type / name / symbol: the type picks the ownership reader and does not change",
  },
  {
    via: ASSET_IMPORT,
    sink: 'RpcService.getMetadata (@Cacheable)',
    why: 'token metadata: display only',
  },
  {
    via: ASSET_IMPORT,
    sink: 'CollectionDao.getContractOwner (@Cacheable)',
    why: 'the DISPLAY owner stored as collections.owner_address; no permission reads it (CollectionDao.isAccountContractOwner reads owner() uncached)',
  },
  {
    via: /^EventPoller(NftTransfer)?Service\./,
    sink: 'EventPollerDao.getLatestBlockNumber (@Cacheable)',
    why:
      'the head (5 s): only an UPPER bound of the range polled (head - confirmations) and a LOWER bound ' +
      '(atLeastBlock) of the pinned ownership read and of the dedup mark; a head up to 5 s old makes the ' +
      'poller poll less far and re-apply more, never read ahead or skip an event. One RPC per event otherwise',
  },
];

type Hit = { root: string; sink: string; path: string[]; at: string };

const analysis = loadProgram(SRC);
const { checker } = analysis;

const isOwn = (node: ts.Node) => {
  const file = node.getSourceFile().fileName;
  return path.resolve(file).startsWith(SRC + path.sep) && !file.endsWith('.d.ts') && !/[\\/]test-support[\\/]/.test(file);
};

const symbolOf = (node: ts.Node) => {
  let sym = checker.getSymbolAtLocation(node);
  if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
  return sym;
};

const nameOf = (node: ts.Node): string => {
  if (ts.isMethodDeclaration(node) || ts.isGetAccessor(node) || ts.isPropertyDeclaration(node)) {
    const cls = node.parent;
    return `${ts.isClassDeclaration(cls) && cls.name ? cls.name.text : '(class)'}.${node.name.getText()}`;
  }
  if (ts.isFunctionDeclaration(node) && node.name) return node.name.text;
  if (ts.isVariableDeclaration(node)) return node.name.getText();
  return '(function)';
};

const bodyOf = (decl: ts.Declaration | undefined): ts.Node | undefined => {
  if (!decl) return undefined;
  if (
    (ts.isMethodDeclaration(decl) || ts.isFunctionDeclaration(decl) || ts.isGetAccessor(decl) ||
      ts.isArrowFunction(decl) || ts.isFunctionExpression(decl)) &&
    (decl as ts.FunctionLikeDeclaration).body
  ) {
    return decl;
  }
  if (
    (ts.isVariableDeclaration(decl) || ts.isPropertyDeclaration(decl)) &&
    decl.initializer &&
    (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
  ) {
    return decl;
  }
  return undefined;
};

const cachedBy = (decl: ts.Node): string | undefined => {
  if (!ts.canHaveDecorators(decl)) return undefined;
  for (const d of ts.getDecorators(decl) ?? []) {
    const callee = ts.isCallExpression(d.expression) ? d.expression.expression : d.expression;
    const name = callee.getText();
    if (CACHED_DECORATORS.has(name)) return `@${name}`;
  }
  return undefined;
};

/** the declarations a root names (`Class.method`, `Class.*`, a free function) */
const resolveRoot = (root: string): ts.Node[] => {
  const [owner, member] = root.split('.');
  if (member !== undefined) {
    const cls = analysis.classes.get(owner);
    if (!cls) return [];
    return cls.members.filter(
      (m) =>
        (ts.isMethodDeclaration(m) || ts.isGetAccessor(m) || ts.isPropertyDeclaration(m)) &&
        !!bodyOf(m as ts.Declaration) &&
        (member === '*' || m.name.getText() === member),
    );
  }
  const found: ts.Node[] = [];
  for (const sf of analysis.program.getSourceFiles()) {
    if (!isOwn(sf)) continue;
    for (const st of sf.statements) {
      if (ts.isFunctionDeclaration(st) && st.name?.text === owner) found.push(st);
      if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          if (d.name.getText() === owner && bodyOf(d)) found.push(d);
        }
      }
    }
  }
  return found;
};

/** names of the functions the last sinksFrom walked (for the self-test) */
let walked: string[] = [];

const sinksFrom = (root: string): Hit[] => {
  const hits = new Map<string, Hit>();
  const seen = new Set<ts.Node>();
  const hit = (sink: string, pathHere: string[], at: ts.Node) => {
    const sf = at.getSourceFile();
    const where = `${path.relative(SRC, sf.fileName)}:${sf.getLineAndCharacterOfPosition(at.getStart()).line + 1}`;
    hits.set(`${sink}|${where}`, { root, sink, path: pathHere, at: where });
  };
  /** a call / reference to `decl` from `pathHere` at node `at` */
  const reach = (decl: ts.Declaration | undefined, pathHere: string[], at: ts.Node) => {
    const body = bodyOf(decl);
    if (!body || !isOwn(body)) return;
    const name = nameOf(body);
    const cached = cachedBy(body);
    if (cached) return hit(`${name} (${cached})`, pathHere, at);
    if (CACHE_READS.has(name)) return hit(name, pathHere, at);
    visit(body, pathHere);
  };
  const visit = (fn: ts.Node, pathSoFar: string[]) => {
    if (seen.has(fn)) return;
    seen.add(fn);
    const pathHere = [...pathSoFar, nameOf(fn)];
    const walk = (node: ts.Node) => {
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const callee = node.expression;
        let decl = checker.getResolvedSignature(node)?.declaration as ts.Declaration | undefined;
        if (!decl) {
          const sym = symbolOf(ts.isPropertyAccessExpression(callee) ? callee.name : callee);
          decl = sym?.valueDeclaration ?? sym?.declarations?.[0];
        }
        reach(decl, pathHere, node);
      } else if (
        (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) &&
        !((ts.isCallExpression(node.parent) || ts.isNewExpression(node.parent)) && node.parent.expression === node) &&
        !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) &&
        !ts.isDecorator(node.parent)
      ) {
        // a function passed by reference: `.then(this.x)`, `map(helper)`
        const sym = symbolOf(ts.isPropertyAccessExpression(node) ? node.name : node);
        const decl = sym?.valueDeclaration;
        if (decl && decl !== fn && (ts.isMethodDeclaration(decl) || ts.isFunctionDeclaration(decl) || ts.isVariableDeclaration(decl) || ts.isPropertyDeclaration(decl))) {
          reach(decl, pathHere, node);
        }
      }
      ts.forEachChild(node, walk);
    };
    const target = ts.isVariableDeclaration(fn) || ts.isPropertyDeclaration(fn) ? fn.initializer : (fn as ts.FunctionLikeDeclaration).body;
    if (target) walk(target);
  };
  for (const start of resolveRoot(root)) {
    // a root that is itself cached answers from the cache
    const cached = cachedBy(start);
    if (cached) hit(`${nameOf(start)} (${cached})`, [], start);
    else visit(start, []);
  }
  walked = [...seen].map(nameOf);
  return [...hits.values()];
};

const ROOTS = [...AUTHORISATION_ROOTS, ...DECISION_ROOTS];
const AUTHORISATION = new Set(AUTHORISATION_ROOTS.map((r) => r.root));
const allHits = ROOTS.flatMap((r) => sinksFrom(r.root));
const exemptionOf = (h: Hit) =>
  AUTHORISATION.has(h.root)
    ? undefined
    : EXEMPT.find((e) => e.sink === h.sink && h.path.some((fn) => e.via.test(fn)));
const show = (h: Hit) => `${h.root}: ${[...h.path].join(' > ')} -> ${h.sink} (${h.at})`;

describe('class B: no decision or authorisation read answers from a cache', () => {
  it('every root exists', () => {
    expect(ROOTS.filter((r) => resolveRoot(r.root).length === 0).map((r) => r.root)).toEqual([]);
  });

  it('nothing reachable from an authorisation check or a state decision is @Cacheable / @CacheOrQueue / @WaitAndCache or a response cache read', () => {
    expect(allHits.filter((h) => !exemptionOf(h)).map(show)).toEqual([]);
  });

  it('every exemption still matches a hit (no stale exemption)', () => {
    const used = new Set(allHits.map(exemptionOf).filter(Boolean));
    expect(EXEMPT.filter((e) => !used.has(e)).map((e) => `${e.via} ${e.sink}`)).toEqual([]);
  });

  it('the guard sees the Z4 shape: the display reader of owner() is cached, the authorisation reader is not', () => {
    const display = sinksFrom('CollectionDao.getContractOwner');
    expect(display.map((h) => h.sink)).toEqual(['CollectionDao.getContractOwner (@Cacheable)']);
    expect(sinksFrom('CollectionDao.readContractOwner')).toEqual([]);
    // a cached method two calls below a root is seen (the fixture's shape)
    expect(sinksFrom('AssetDao.syncAssetOnChain').map((h) => h.sink)).toEqual(
      expect.arrayContaining(['AssetDao._findCacheContract (@Cacheable)', 'RpcService.getContractInfo (@Cacheable)']),
    );
  });

  it('the walk is deep: from the state decisions it reaches the pinned eth_call helper and the RPC provider factory', () => {
    sinksFrom('OrderStateService.*');
    expect(walked).toEqual(expect.arrayContaining(['OrderStateService.pinnedCall', 'RpcHandlerService.createStaticJsonRpcProvider']));
    expect(walked.length).toBeGreaterThan(50);
  });
});
