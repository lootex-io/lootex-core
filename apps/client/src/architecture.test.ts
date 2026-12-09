/**
 * Architecture rules Biome 1.9 cannot express (it has no path-pattern import
 * restrictions). Each rule scans the source tree with comments removed, so
 * JSDoc examples do not count, and fails with the offending file:line list.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = path.dirname(fileURLToPath(import.meta.url));
const SELF = 'architecture.test.ts';

type SourceFile = {
  /** Path relative to src/, with forward slashes */
  rel: string;
  /** Source with comments blanked out (line numbers kept) */
  code: string;
  /** Same, with the contents of string and template literals blanked too */
  bare: string;
};

const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')
      ? [full]
      : [];
  });

// a slash after one of these starts a regex literal, not a division
// (`<` is left out: in JSX it is followed by `/` of a closing tag)
const REGEX_PRECEDERS = new Set([...'(,=:[!&|?{};+-*%~^', '']);

/**
 * Blanks comments (and optionally string contents) while keeping every
 * newline, so offsets map to the original line numbers.
 */
const strip = (src: string, blankStrings: boolean): string => {
  let out = '';
  let i = 0;
  let lastSignificant = '';
  const blank = (s: string) => s.replace(/[^\n]/g, ' ');

  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];

    if (c === '/' && next === '/') {
      const end = src.indexOf('\n', i);
      const stop = end === -1 ? src.length : end;
      out += blank(src.slice(i, stop));
      i = stop;
    } else if (c === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? src.length : end + 2;
      out += blank(src.slice(i, stop));
      i = stop;
    } else if (c === '/' && REGEX_PRECEDERS.has(lastSignificant)) {
      // regex literal: copy verbatim up to the closing slash
      let j = i + 1;
      let inClass = false;
      while (j < src.length && src[j] !== '\n') {
        const ch = src[j];
        if (ch === '/' && !inClass) break;
        if (ch === '[') inClass = true;
        if (ch === ']') inClass = false;
        j += ch === '\\' ? 2 : 1;
      }
      out += src.slice(i, j + 1);
      i = j + 1;
      lastSignificant = '/';
    } else if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== c) {
        if (src[j] === '\\') j++;
        else if (c !== '`' && src[j] === '\n') break;
        j++;
      }
      const body = src.slice(i + 1, j);
      out += c + (blankStrings ? blank(body) : body) + (src[j] ?? '');
      i = j + 1;
      lastSignificant = c;
    } else {
      out += c;
      if (!/\s/.test(c)) lastSignificant = c;
      i++;
    }
  }
  return out;
};

const files: SourceFile[] = walk(SRC)
  .map((full) => {
    const raw = readFileSync(full, 'utf8');
    return {
      rel: path.relative(SRC, full).split(path.sep).join('/'),
      code: strip(raw, false),
      bare: strip(raw, true),
    };
  })
  .filter((file) => file.rel !== SELF);

const isTest = (file: SourceFile) => /\.test\.tsx?$/.test(file.rel);
const inSdk = (file: SourceFile) => file.rel.startsWith('sdk/');

const lineOf = (text: string, index: number) =>
  text.slice(0, index).split('\n').length;

/** Every match of `pattern` in the chosen view of each file, as file:line: text */
const findAll = (
  scope: SourceFile[],
  pattern: RegExp,
  view: 'code' | 'bare' = 'code',
): string[] =>
  scope.flatMap((file) =>
    [...file[view].matchAll(new RegExp(pattern.source, 'g'))].map(
      (match) =>
        `${file.rel}:${lineOf(file[view], match.index ?? 0)}: ${match[0].trim()}`,
    ),
  );

describe('a. sdk/ is independent of the app', () => {
  const APP_DIRS = ['features', 'app', 'components', 'hooks', 'lib', 'utils'];

  it('sdk/** imports nothing from features/, app/, components/, hooks/, lib/, utils/', () => {
    const offenders = files.filter(inSdk).flatMap((file) =>
      [
        ...file.code.matchAll(
          /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g,
        ),
      ]
        .filter((match) => {
          const spec = match[1];
          let target: string | undefined;
          if (spec.startsWith('@/')) target = spec.slice(2);
          else if (spec.startsWith('.'))
            target = path.posix.join(path.posix.dirname(file.rel), spec);
          if (!target) return false;
          return APP_DIRS.some(
            (dir) => target === dir || target.startsWith(`${dir}/`),
          );
        })
        .map(
          (match) =>
            `${file.rel}:${lineOf(file.code, match.index ?? 0)} imports ${match[1]}`,
        ),
    );

    expect(
      offenders,
      'sdk/ must not depend on app code; move the shared piece into sdk/',
    ).toEqual([]);
  });
});

describe('b. chain ids and contract addresses live in sdk/**/constants.ts', () => {
  const isConstants = (file: SourceFile) =>
    inSdk(file) && file.rel.endsWith('/constants.ts');
  // test fixtures may use any address they like
  const scope = files.filter((file) => !isConstants(file) && !isTest(file));

  it('no hard-coded 0x + 40 hex address literal', () => {
    expect(
      findAll(scope, /(['"`])0x[0-9a-fA-F]{40}\1/),
      'Hard-coded address: add it to an sdk/**/constants.ts and import it',
    ).toEqual([]);
  });

  it('no hard-coded chain id', () => {
    const offenders = [
      // chainId === 1, chain.id !== 137, chainId: 1868, chainId = 1
      ...findAll(
        scope,
        /\b(?:chainId|chain_id|chainID|chain\.id)\s*(?:[!=]==?|=(?!=)|:)\s*\d+\b/,
        'bare',
      ),
      // 1868 === chainId
      ...findAll(
        scope,
        /\b\d+\s*[!=]==?\s*(?:chainId|chain_id|chainID|chain\.id)\b/,
        'bare',
      ),
      // well-known ids of the chains this marketplace runs on, as bare numbers
      ...findAll(scope, /(?<![\w.])(?:1868|1946)(?![\w.])/, 'bare'),
    ];

    expect(
      [...new Set(offenders)],
      'Hard-coded chain id: use activeChain / defaultChain or a constant from sdk/**/constants.ts',
    ).toEqual([]);
  });
});

describe('c. every transaction goes through one checked path', () => {
  const WALLET_HOOK = 'features/wallet/use-send-transaction.tsx';
  const SENDERS = [
    'useSendTransaction',
    'useWriteContract',
    'sendTransaction',
    'writeContract',
    'sendRawTransaction',
  ];
  const SENDER_MODULES = /^(?:wagmi|viem|@wagmi\/core)(?:\/.*)?$/;

  it(`wagmi/viem senders are used only in ${WALLET_HOOK}`, () => {
    const scope = files.filter((file) => file.rel !== WALLET_HOOK);

    const imported = scope.flatMap((file) =>
      [
        ...file.code.matchAll(
          // import { … } from / export { … } from (a re-export is an import too)
          /\b(?:import|export)\s+(?:type\s+)?\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g,
        ),
      ]
        .filter((match) => SENDER_MODULES.test(match[2]))
        .flatMap((match) =>
          match[1]
            .split(',')
            .map(
              (name) =>
                name
                  .trim()
                  .replace(/^type\s+/, '')
                  .split(/\s+as\s+/)[0],
            )
            .filter((name) => SENDERS.includes(name))
            .map(
              (name) =>
                `${file.rel}:${lineOf(file.code, match.index ?? 0)} imports ${name} from ${match[2]}`,
            ),
        ),
    );

    // walletClient.sendTransaction(...), client.writeContract(...), ...
    const called = findAll(
      scope,
      /\.\s*(?:sendTransaction|sendTransactionAsync|writeContract|writeContractAsync|sendRawTransaction)\s*\(/,
    );

    expect(
      [...imported, ...called],
      `Send transactions only through useSendTransaction from ${WALLET_HOOK}, with a CheckedTransaction built by the SDK`,
    ).toEqual([]);
  });

  it('CheckedTransaction is only created inside sdk/', () => {
    const outside = files.filter((file) => !inSdk(file));
    const offenders = [
      ...findAll(outside, /\bcheckTransaction\b/),
      ...findAll(outside, /\bcheckedTransactionBrand\b/),
      ...findAll(outside, /\bas\s+CheckedTransaction\b/),
      ...findAll(outside, /<\s*CheckedTransaction\s*>\s*[({[\w]/),
      // inside sdk/ only checkTransaction itself may brand a value
      ...findAll(
        files.filter(
          (file) =>
            inSdk(file) &&
            file.rel !== 'sdk/marketplace/checked-transaction.ts',
        ),
        /\bas\s+CheckedTransaction\b/,
      ),
    ];

    expect(
      offenders,
      'Only the SDK builders may create a CheckedTransaction (via checkTransaction)',
    ).toEqual([]);
  });
});

describe('d. API paths are built only in sdk/', () => {
  it('no raw /v3/ path outside sdk/**', () => {
    expect(
      findAll(
        files.filter((file) => !inSdk(file)),
        /['"`]\/v3\//,
      ),
      'Call the endpoint through apiClient (sdk/api/endpoints) instead of a raw path',
    ).toEqual([]);
  });
});

describe('e. a URL from data reaches href/src only through utils/safe-url (S14)', () => {
  /**
   * Every JSX `href={…}` / `src={…}` must be one of:
   *   1. a string literal
   *   2. a template literal that starts with `/` and a constant first path
   *      segment (`/collections/${slug}`): an internal route, it can not
   *      become another scheme or another host
   *   3. `safeUrl(…)` / `safeImageUrl(…)`, optionally `?? '<literal>'`
   *   4. an identifier (optionally `?? '<literal>'`) whose `const` in the
   *      same file is computed by safeUrl / safeImageUrl
   *   5. an object `{ pathname: '/…' or `/…`, … }` with no protocol/host/href
   *      (next/link internal route)
   * Allowed exceptions, each for a stated reason:
   *   - on the sink components `Image` (components/image.tsx) and `Link`
   *     (components/link.tsx): they pass their prop through safeImageUrl /
   *     safeUrl themselves (tested in utils/safe-url.test.ts)
   *   - `config.…` in a file that imports `config` from '@/lib/config':
   *     operator build-time settings, not stored data
   *   - `getBlockExplorerUrl(…)`: the configured chain's explorer + an address
   */
  const SINKS: Record<string, string> = {
    'components/image': 'Image',
    'components/link': 'Link',
  };
  const STRING = String.raw`(?:'[^'\n]*'|"[^"\n]*")`;
  const FALLBACK = new RegExp(String.raw`^\s*(?:\?\?\s*${STRING}\s*)?$`);

  /** index of the bracket closing the one at `open` (string contents blanked in `bare`) */
  const closing = (bare: string, open: number) => {
    const pairs: Record<string, string> = { '{': '}', '(': ')', '[': ']' };
    const stack: string[] = [];
    for (let i = open; i < bare.length; i++) {
      const c = bare[i];
      if (pairs[c]) stack.push(pairs[c]);
      else if (c === stack[stack.length - 1]) {
        stack.pop();
        if (stack.length === 0) return i;
      }
    }
    return -1;
  };

  /** local names bound to the sink components in this file */
  const sinkNames = (file: SourceFile) =>
    new Set(
      [
        ...file.code.matchAll(
          /\bimport\s+\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g,
        ),
      ].flatMap((match) => {
        const spec = match[2];
        const target = spec.startsWith('@/')
          ? spec.slice(2)
          : spec.startsWith('.')
            ? path.posix.join(path.posix.dirname(file.rel), spec)
            : '';
        const exported = SINKS[target];
        if (!exported) return [];
        return match[1]
          .split(',')
          .map((name) => name.trim().split(/\s+as\s+/))
          .filter(([name]) => name === exported)
          .map((parts) => parts[parts.length - 1]);
      }),
    );

  const allowed = (file: SourceFile, expr: string, exprBare: string) => {
    const text = expr.trim();
    if (new RegExp(`^${STRING}$`).test(text)) return true;
    if (/^`\/[\w-]/.test(text) && /^`[^`]*`$/.test(exprBare.trim()))
      return true;
    const call = /^(safeUrl|safeImageUrl|getBlockExplorerUrl)\s*\(/.exec(text);
    if (call) {
      const bareText = exprBare.trim();
      const end = closing(bareText, call[0].length - 1);
      return end > 0 && FALLBACK.test(text.slice(end + 1));
    }
    const ident = /^([A-Za-z_$][\w$]*)\s*(.*)$/s.exec(text);
    if (ident && FALLBACK.test(ident[2])) {
      const decl = new RegExp(
        String.raw`\bconst\s+${ident[1]}\b[^;]*?=[^;]*?\bsafe(?:Image)?Url\s*\(`,
      );
      if (decl.test(file.code)) return true;
    }
    if (
      /^config(?:\.\w+)+$/.test(text) &&
      /\bimport\s+\{[^}]*\bconfig\b[^}]*\}\s*from\s*['"]@\/lib\/config['"]/.test(
        file.code,
      )
    )
      return true;
    if (
      text.startsWith('{') &&
      /\bpathname\s*:\s*[`'"]\/[\w-]/.test(text) &&
      !/\b(?:protocol|host|hostname|href)\s*:/.test(text)
    )
      return true;
    return false;
  };

  it('no JSX href/src takes a value that did not pass through safeUrl', () => {
    const offenders = files
      .filter((file) => file.rel.endsWith('.tsx') && !isTest(file))
      .flatMap((file) => {
        const sinks = sinkNames(file);
        return [...file.bare.matchAll(/\b(href|src)\s*=\s*\{/g)].flatMap(
          (match) => {
            const open = (match.index ?? 0) + match[0].length - 1;
            const close = closing(file.bare, open);
            const expr = file.code.slice(open + 1, close);
            const before = file.bare.slice(0, match.index);
            const element = [
              ...before.matchAll(/<([A-Za-z][\w.]*)/g),
            ].pop()?.[1];
            if (element && sinks.has(element)) return [];
            if (allowed(file, expr, file.bare.slice(open + 1, close)))
              return [];
            return [
              `${file.rel}:${lineOf(file.code, match.index ?? 0)}: <${element} ${match[1]}={${expr.trim().replace(/\s+/g, ' ').slice(0, 80)}}>`,
            ];
          },
        );
      });

    expect(
      offenders,
      'URL from data in href/src: pass it through safeUrl / safeImageUrl (utils/safe-url.ts)',
    ).toEqual([]);
  });

  /**
   * The same for script navigation: the first argument of `window.open(`,
   * `location.assign(` / `location.replace(`, and the value assigned to
   * `location.href =`, must be allowed by the same rules as href/src.
   */
  const NAV = /\b(?:(?:window\.)?open|location\.(?:assign|replace))\s*\(|\blocation\.href\s*=(?!=)/g;
  /** end of the expression starting at `from`: a top-level `,` `;` `)` `}` or newline */
  const exprEnd = (bare: string, from: number) => {
    let depth = 0;
    let inTemplate = false;
    for (let i = from; i < bare.length; i++) {
      const c = bare[i];
      if (c === '`') inTemplate = !inTemplate;
      if (inTemplate) continue;
      if ('([{'.includes(c)) depth++;
      else if (')]}'.includes(c)) {
        if (depth === 0) return i;
        depth--;
      } else if (depth === 0 && (c === ',' || c === ';' || c === '\n'))
        return i;
    }
    return bare.length;
  };
  const navOffenders = (file: SourceFile) =>
    [...file.bare.matchAll(NAV)].flatMap((match) => {
      const start = (match.index ?? 0) + match[0].length;
      const end = exprEnd(file.bare, start);
      const expr = file.code.slice(start, end);
      if (!expr.trim() || allowed(file, expr, file.bare.slice(start, end)))
        return [];
      return [
        `${file.rel}:${lineOf(file.code, match.index ?? 0)}: ${match[0].trim()} ${expr.trim().replace(/\s+/g, ' ').slice(0, 80)}`,
      ];
    });

  it('the rule sees a navigation sink fed from data (self-check)', () => {
    const code = [
      'export const go = (c: { url: string }) => {',
      '  window.open(c.url, "_blank");',
      '  window.location.href = c.url;',
      '  window.open(`/collections/${c.url}`, "_blank");',
      '  window.location.assign(safeUrl(c.url) ?? "/");',
      '};',
    ].join('\n');
    const bare = code.replace(/`[^`]*`/g, (s) => `\`${' '.repeat(s.length - 2)}\``)
      .replace(/"[^"\n]*"/g, (s) => `"${' '.repeat(s.length - 2)}"`);
    expect(
      navOffenders({ rel: 'probe.ts', code, bare }).map((o) => o.split(': ')[1]),
    ).toEqual(['window.open( c.url', 'location.href = c.url']);
  });

  it('no window.open / location.href / location.assign takes a URL that did not pass through safeUrl', () => {
    const offenders = files
      .filter((file) => !isTest(file))
      .flatMap(navOffenders);
    expect(
      offenders,
      'URL from data in navigation: pass it through safeUrl (utils/safe-url.ts)',
    ).toEqual([]);
  });
});

describe('f. an offer can not enter the buy path (S3)', () => {
  it('the UI fulfils only through buyListings / acceptOffers, never the kind-agnostic fulfillOrders', () => {
    expect(
      findAll(
        files.filter((file) => !inSdk(file) && !isTest(file)),
        /\.fulfillOrders\s*\(/,
        'bare',
      ),
      'Use marketplace.buyListings (ListingOrder[]) or marketplace.acceptOffers (OfferOrder[]): fulfillOrders takes any order',
    ).toEqual([]);
  });
});

describe('g. the SSR forwarding secret never reaches the browser (product owner 2026-12-08)', () => {
  const SERVER_CLIENT = 'lib/lootex-server.ts';
  const isClientFile = (file: SourceFile) =>
    /^\s*['"]use client['"]/.test(file.code);

  it('SSR_FORWARD_SECRET is read only in lib/lootex-server.ts, and never as NEXT_PUBLIC_*', () => {
    expect(
      findAll(
        files.filter((file) => !isTest(file) && file.rel !== SERVER_CLIENT),
        /SSR_FORWARD_SECRET/,
      ),
      'Only lib/lootex-server.ts (server components) may read the forwarding secret',
    ).toEqual([]);
    expect(
      findAll(files, /NEXT_PUBLIC_SSR_FORWARD|NEXT_PUBLIC_[A-Z_]*SECRET_FORWARD/),
    ).toEqual([]);
    const nextConfig = readFileSync(
      path.join(SRC, '..', 'next.config.mjs'),
      'utf8',
    );
    expect(
      nextConfig.includes('SSR_FORWARD_SECRET'),
      'next.config.mjs must not pass the forwarding secret into the bundle (env / publicRuntimeConfig)',
    ).toBe(false);
  });

  it('lib/lootex-server.ts is imported only by server files under app/', () => {
    const importers = files.filter(
      (file) =>
        !isTest(file) &&
        /from\s+['"](@\/lib\/lootex-server|\.\.?\/(?:[^'"]*\/)?lootex-server)['"]/.test(
          file.code,
        ),
    );
    const offenders = importers
      .filter((file) => !file.rel.startsWith('app/') || isClientFile(file))
      .map((file) => file.rel);
    expect(
      offenders,
      'Client code (features/, components/, hooks/, "use client" files) must use lib/lootex; only server pages use lib/lootex-server',
    ).toEqual([]);
    // the rule sees something: the server pages use it
    expect(importers.length).toBeGreaterThan(0);
  });

  it('lib/lootex-server.ts itself is not a client file', () => {
    const own = files.find((file) => file.rel === SERVER_CLIENT);
    expect(own && !isClientFile(own)).toBe(true);
  });
});

describe('h. API paths are built only by apiPath, from checked segments (review 6, X3)', () => {
  const ENDPOINTS = 'sdk/api/endpoints/';
  const PATH_MODULE = 'sdk/api/path.ts';

  /** top-level arguments of every `apiPath(` call that are not a fixed word or a checked segment */
  const apiPathArgOffenders = (scope: SourceFile[]): string[] =>
    scope.flatMap((file) =>
      [...file.code.matchAll(/\bapiPath\(/g)].flatMap((match) => {
        const start = (match.index ?? 0) + match[0].length;
        const args: string[] = [];
        let depth = 0;
        let current = '';
        for (let i = start; i < file.code.length; i++) {
          const c = file.code[i];
          if (depth === 0 && (c === ',' || c === ')')) {
            if (current.trim()) args.push(current.trim());
            current = '';
            if (c === ')') break;
            continue;
          }
          if ('([{'.includes(c)) depth++;
          if (')]}'.includes(c)) depth--;
          current += c;
        }
        return args
          .filter(
            (arg) =>
              !/^(['"])[A-Za-z][A-Za-z0-9-]*\1$/.test(arg) &&
              !/^segment\.[A-Za-z]+\([\s\S]*\)$/.test(arg) &&
              !/^\.\.\.(assetSegments|contractSegments)\([\s\S]*\)$/.test(arg),
          )
          .map(
            (arg) =>
              `${file.rel}:${lineOf(file.code, match.index ?? 0)}: apiPath argument ${arg.replace(/\s+/g, ' ').slice(0, 60)}`,
          );
      }),
    );

  /** offenders of the rule in `scope` (exported for the self-check below) */
  const pathOffenders = (scope: SourceFile[]): string[] => {
    const endpoints = scope.filter(
      (file) => file.rel.startsWith(ENDPOINTS) && !isTest(file),
    );
    return [
      // every request path is apiPath(...) — no string, no template, no variable
      ...findAll(endpoints, /\bpath\s*:\s*(?!apiPath\()[^\s,}]+/),
      // no template literal with an interpolation that is a path
      ...findAll(endpoints, /`\s*\/[^`]*\$\{[^`]*`/),
      // apiPath takes only fixed words and segment.<kind>(…) values
      ...apiPathArgOffenders(endpoints),
      // no string concatenation
      ...findAll(endpoints, /(['"`]\s*\+(?!\+))|((?<!\+)\+\s*['"`])/, 'bare'),
      // nobody but path.ts makes a checked path or segment by a cast
      ...findAll(
        scope.filter((file) => file.rel !== PATH_MODULE && !isTest(file)),
        /\bas\s+(unknown\s+as\s+)?(ApiPath|PathSegment)\b/,
      ),
    ];
  };

  it('every path in sdk/api/endpoints/** is apiPath(fixed words, segment.<kind>(value))', () => {
    expect(
      pathOffenders(files),
      'Build the path with apiPath(...) and segment.<kind>(value) from sdk/api/path.ts: a value interpolated into a path can name another route (X3)',
    ).toEqual([]);
  });

  it('the rule sees interpolated, concatenated and raw paths (self-check)', () => {
    const code = [
      "export const e = (request, slug: string) => ({",
      "  a: () => request({ path: `/v3/collections/${slug}` }),",
      "  b: () => request({ path: '/v3/collections/' + slug }),",
      "  c: () => request({ path: '/v3/orders' }),",
      "  d: () => request({ path: apiPath('v3', 'collections', segment.slug(slug)) }),",
      "  e: () => request({ path: p as ApiPath }),",
      "  f: () => request({ path: apiPath('v3', `${slug}`, slug) }),",
      "});",
    ].join('\n');
    const bare = strip(code, true);
    const probe = { rel: `${ENDPOINTS}probe.ts`, code: strip(code, false), bare };
    expect(pathOffenders([probe]).map((o) => o.split(':')[1])).toEqual([
      '2', // path: `…${slug}`
      '3', // path: '…' + slug
      '4', // path: '/v3/orders'
      '6', // path: p as ApiPath
      '2', // the interpolated template
      '7', // apiPath(`${slug}`)
      '7', // apiPath(slug)
      '3', // the concatenation
      '6', // the cast
    ]);
  });

  it('the SSR pages take route values only through the SDK endpoints (no raw path, no own fetch of the API)', () => {
    const pages = files.filter((file) => file.rel.startsWith('app/') && !isTest(file));
    expect(
      findAll(pages, /\bfetch\s*\(|\.request\s*\(/),
      'An SSR page must call an apiClient endpoint (its path is built by apiPath), not fetch the API itself',
    ).toEqual([]);
  });
});
