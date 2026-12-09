// Boundary rules for apps/server. Each rule names a mistake that was already
// made in this codebase (verification/tlc-findings.md, trust-pyramid-plan.md);
// they are errors, `pnpm lint` fails on any of them and CI runs it.
// Exceptions are per file in `overrides` below, each with its reason; the list
// may only shrink.
//
//   pnpm lint        check (no --fix; a check must not edit the tree)
//   pnpm lint:fix    let ESLint fix what it can
// T2 / B2 (third review): no caught error (text or object) in an HTTP
// exception or a response; review 4 (U1 / B1): no `debug` field anywhere and
// no caught error assigned into a result object; see eslint/error-disclosure.cjs
const ERROR_DISCLOSURE = require('./eslint/error-disclosure.cjs');
const ORDER_FLAG_KEYS = '/^(status|isFillable|isCancelled|isExpired)$/';
const ORDER_WRITE = 'Order state is changed only through core/order-state (OrderStateService); the database trigger seaport_order_status_guard refuses the rest.';

const ADDRESS_LITERAL = {
  // Swagger examples (`@ApiProperty({ example: '0x…' })`) are documentation.
  selector: "Literal[value=/^0x[0-9a-fA-F]{40}$/]:not(Property[key.name='example'] > Literal)",
  message: 'No contract or wallet address literals: read them from ActiveChainConfig (common/utils/chain.config.ts) or a constants file.',
};
const CHAIN_ID_LITERAL = [
  {
    selector: "BinaryExpression[operator=/^[!=]==?$/][left.name=/^chain_?[iI]d$/][right.type='Literal'][right.raw=/^['\"]?[0-9]+['\"]?$/]",
    message: 'No chain id literals: compare with ActiveChainConfig.id.',
  },
  {
    selector: "BinaryExpression[operator=/^[!=]==?$/][left.property.name=/^chain_?[iI]d$/][right.type='Literal'][right.raw=/^['\"]?[0-9]+['\"]?$/]",
    message: 'No chain id literals: compare with ActiveChainConfig.id.',
  },
  {
    selector: "Property[key.name=/^chain_?[iI]d$/][value.type='Literal'][value.raw=/^['\"]?[0-9]+['\"]?$/]",
    message: 'No chain id literals: use ActiveChainConfig.id.',
  },
  {
    selector: "SwitchCase[test.type='Literal'][test.raw=/^['\"]?(1|10|56|137|5000|8453|1868|1946|42161|43114)['\"]?$/]",
    message: 'No per-chain branches: this is a single-chain server (ActiveChainConfig).',
  },
];
const ORDER_STATE_WRITES = [
  // seaportOrderRepository.update(…), SeaportOrder.upsert(…), …
  {
    selector: "CallExpression[callee.property.name=/^(update|upsert|bulkCreate|increment|decrement)$/][callee.object.property.name=/^seaportOrder(Repository)?$/]",
    message: ORDER_WRITE,
  },
  {
    selector: "CallExpression[callee.property.name=/^(update|upsert|bulkCreate|increment|decrement)$/][callee.object.name=/^(SeaportOrder|seaportOrder(Repository)?)$/]",
    message: ORDER_WRITE,
  },
  // anything.update({ status | isFillable | isCancelled | isExpired: … }) / .set({ … })
  {
    selector: `CallExpression[callee.property.name=/^(update|set|upsert)$/] > ObjectExpression.arguments:first-child > Property.properties[key.name=${ORDER_FLAG_KEYS}]`,
    message: ORDER_WRITE,
  },
  // order.isFillable = false (a where-clause object such as `ordersWhere.isFillable = true` is a read)
  {
    selector: "AssignmentExpression[left.type='MemberExpression'][left.object.name!=/[wW]here$/][left.property.name=/^(isFillable|isCancelled|isExpired)$/]",
    message: ORDER_WRITE,
  },
  // raw SQL: UPDATE seaport_order … (any column: version, status, flags, amounts)
  {
    selector: 'TemplateElement[value.raw=/UPDATE\\s+"?seaport_order"?\\s/i]',
    message: ORDER_WRITE,
  },
  {
    selector: 'Literal[value=/UPDATE\\s+"?seaport_order"?\\s/i]',
    message: ORDER_WRITE,
  },
];

// R7  No request data in SQL text (G1: `timeRange` was interpolated into a
// table name of a raw query). Values go in `replacements` / `bind`; an
// identifier (table, column, sort direction) comes from an UPPER_CASE constant
// or a lookup in an UPPER_CASE constant map (`TRADING_BOARD_TABLE[timeRange]`).
// A "SQL template" is a template literal passed to `.query(` / `literal(`, one
// assigned to or pushed onto a binding whose name ends in Sql / SQL / Clauses
// (or is `sql`), or one whose text reads like SQL (SELECT … FROM, WHERE, JOIN,
// ORDER BY, …) and is not a log or error message. Inside one, `${…}` may only be:
//   a literal; an UPPER_CASE constant or a member of one; another SQL-named
//   binding or `<sqlNamed>.join(…)` (its own pieces are checked by this rule);
//   `cond ? <one of these> : <one of these>`; or the one helper
//   `sqlParam(...)` (common/utils/sql.ts: a checked :placeholder name, tested).
// Anything else, e.g. `${filter.isVerified}` or `${dto.timeRange}`, is an error.
// No quoting helper is allowed (review 3, T1): `escapeString` of the
// `escape-sql-string` package (and any `escape(…)`) was exempted here and
// pasted a quoted keyword into a literal ORDER BY; quoting is correct only
// for one dialect setting. Values are bound (`replacements` / `bind`) or are
// a value of a Sequelize where / fn structure.
// Sequelize builders whose argument becomes SQL text: `literal(x)` (any form),
// `col(x)` and the function name of `fn(name, …)`, and the type of
// `cast(v, type)` take only a literal or an UPPER_CASE constant.
const SQL_NAME = '/(^sql|Sql|SQL|Clauses)$/';
const UPPER_CASE = '/^[A-Z][A-Z0-9_]*$/';
const SQL_HELPER = '/^(sqlParam)$/';
const SQL_SAFE = [
  'Literal',
  'TemplateLiteral[expressions.length=0]',
  `Identifier[name=${UPPER_CASE}]`,
  `MemberExpression[object.name=${UPPER_CASE}]`,
  `Identifier[name=${SQL_NAME}]`,
  `MemberExpression[property.name=${SQL_NAME}]`,
  `SpreadElement[argument.name=${SQL_NAME}]`,
  `CallExpression[callee.property.name='join'][callee.object.name=${SQL_NAME}]`,
  `CallExpression[callee.property.name='join'][callee.object.property.name=${SQL_NAME}]`,
  `CallExpression[callee.name=${SQL_HELPER}]`,
  `CallExpression[callee.property.name=${SQL_HELPER}]`,
];
const NOT_SQL_SAFE = SQL_SAFE.map((s) => `:not(${s})`).join('');
// a call to a function named like SQL builds SQL (its templates are checked)
const NOT_SQL_BUILDER = `:not(CallExpression[callee.name=${SQL_NAME}]):not(CallExpression[callee.property.name=${SQL_NAME}])`;
const SQL_KEYWORDS = '/\\b(select\\s[\\s\\S]*\\sfrom|insert\\s+into|delete\\s+from|update\\s+\\w+\\s+set|where|(inner|left|right)\\s+join|order\\s+by|group\\s+by)\\b/i';
// a message for a person (log line, error) may quote SQL; it never runs
const LOG_CALL = ':matches(CallExpression[callee.property.name=/^(log|debug|verbose|info|warn|error)$/], NewExpression)';
const SQL_TEMPLATES = [
  "CallExpression[callee.property.name=/^(query|literal)$/] > TemplateLiteral.arguments",
  "CallExpression[callee.name='literal'] > TemplateLiteral.arguments",
  `VariableDeclarator[id.name=${SQL_NAME}] > TemplateLiteral.init`,
  `VariableDeclarator[id.name=${SQL_NAME}] > ArrowFunctionExpression.init > TemplateLiteral.body`,
  `VariableDeclarator[id.name=${SQL_NAME}] > ArrayExpression.init > TemplateLiteral.elements`,
  `AssignmentExpression[left.name=${SQL_NAME}] > TemplateLiteral.right`,
  `AssignmentExpression[left.name=${SQL_NAME}] > ArrayExpression.right > TemplateLiteral.elements`,
  `CallExpression[callee.property.name=/^(push|unshift)$/][callee.object.name=${SQL_NAME}] > TemplateLiteral.arguments`,
  `TemplateLiteral:has(> TemplateElement[value.raw=${SQL_KEYWORDS}]):not(${LOG_CALL} *)`,
];
const SQL_MESSAGE =
  'No request data in SQL text (R7, G1): pass values as :replacements, take identifiers from an UPPER_CASE constant map, and build fragments in *Sql / *Clauses bindings. See R7 in apps/server/.eslintrc.cjs.';
const SQL_INJECTION = [
  ...SQL_TEMPLATES.flatMap((t) => [
    { selector: `${t} > *.expressions${NOT_SQL_SAFE}:not(ConditionalExpression)`, message: SQL_MESSAGE },
    { selector: `${t} > ConditionalExpression.expressions > *.consequent${NOT_SQL_SAFE}`, message: SQL_MESSAGE },
    { selector: `${t} > ConditionalExpression.expressions > *.alternate${NOT_SQL_SAFE}`, message: SQL_MESSAGE },
  ]),
  // what flows into an SQL binding or into .query( without being a template
  {
    selector: `CallExpression[callee.property.name=/^(query|literal)$/] > *.arguments:first-child:not(TemplateLiteral)${NOT_SQL_SAFE}${NOT_SQL_BUILDER}`,
    message: SQL_MESSAGE,
  },
  {
    selector: `VariableDeclarator[id.name=${SQL_NAME}] > *.init:not(TemplateLiteral):not(ArrowFunctionExpression):not(ArrayExpression)${NOT_SQL_SAFE}${NOT_SQL_BUILDER}`,
    message: SQL_MESSAGE,
  },
  {
    selector: `VariableDeclarator[id.name=${SQL_NAME}] > ArrayExpression.init > *.elements:not(TemplateLiteral)${NOT_SQL_SAFE}`,
    message: SQL_MESSAGE,
  },
  {
    selector: `AssignmentExpression[left.name=${SQL_NAME}] > *.right:not(TemplateLiteral):not(ArrayExpression)${NOT_SQL_SAFE}${NOT_SQL_BUILDER}`,
    message: SQL_MESSAGE,
  },
  {
    selector: `AssignmentExpression[left.name=${SQL_NAME}] > ArrayExpression.right > *.elements:not(TemplateLiteral)${NOT_SQL_SAFE}`,
    message: SQL_MESSAGE,
  },
  {
    selector: `CallExpression[callee.property.name=/^(push|unshift)$/][callee.object.name=${SQL_NAME}] > *.arguments:not(TemplateLiteral)${NOT_SQL_SAFE}`,
    message: SQL_MESSAGE,
  },
  // review 3: an imported `literal(x)` (not only `Sequelize.literal(x)`)
  {
    selector: `CallExpression[callee.name='literal'] > *.arguments:first-child:not(TemplateLiteral)${NOT_SQL_SAFE}${NOT_SQL_BUILDER}`,
    message: SQL_MESSAGE,
  },
  // review 3: identifiers / function names / types that Sequelize pastes as text
  {
    // (a bare `fn(…)` is usually a callback: only Sequelize.fn / sequelize.fn)
    selector: `CallExpression:matches([callee.name='col'], [callee.property.name='col'], [callee.object.name=/^[sS]equelize(Instance)?$/][callee.property.name='fn'], [callee.object.property.name=/^[sS]equelize(Instance)?$/][callee.property.name='fn']) > *.arguments:first-child${NOT_SQL_SAFE}`,
    message: SQL_MESSAGE,
  },
  {
    selector: `CallExpression:matches([callee.name='cast'], [callee.property.name='cast']) > *.arguments:nth-child(2)${NOT_SQL_SAFE}`,
    message: SQL_MESSAGE,
  },
  // review 3: no quoting helper of any name (escape-sql-string, sqlstring, pg-format, …)
  {
    selector: "ImportDeclaration[source.value=/^(escape-sql-string|sqlstring|sql-escape|pg-format|pg-escape)$/]",
    message: 'No SQL quoting helper (R7, review 3 T1): bind the value (replacements / bind) or pass it as a Sequelize where / fn value.',
  },
  {
    selector: `CallExpression:matches([callee.name=/^(escape|escapeString|escapeLiteral|escapeIdentifier)$/], [callee.property.name=/^(escape|escapeString|escapeLiteral|escapeIdentifier)$/])`,
    message: 'No SQL quoting helper (R7, review 3 T1): bind the value (replacements / bind) or pass it as a Sequelize where / fn value.',
  },
];

// R8  A tokenURI / image / animation_url is chosen by whoever deployed the
// contract. Fetching it with axios / HttpService let a tokenURI of
// http://169.254.169.254/… or http://postgres:5432 read cloud credentials and
// probe the internal network, with no timeout or size cap (review R9). Such
// URLs go through common/safe-fetch; raw HTTP calls are allowed only in the
// files listed in `overrides` that call a fixed, configured endpoint.
const RAW_HTTP_MESSAGE =
  'No raw HTTP calls: fetch a contract- or metadata-supplied URL with safeFetch / safeFetchJson (common/safe-fetch). A fixed, configured endpoint needs a per-file exception in .eslintrc.cjs overrides with its reason.';
const RAW_HTTP = [
  // axios(…), fetch(…)
  { selector: "CallExpression[callee.name=/^(axios|fetch)$/]", message: RAW_HTTP_MESSAGE },
  // axios.get(…), axios.request(…), got.get(…), undici.request(…)
  { selector: "CallExpression[callee.object.name=/^(axios|got|undici)$/]", message: RAW_HTTP_MESSAGE },
  // this.httpService.get(…) / httpService.head(…)
  { selector: "CallExpression[callee.object.property.name='httpService']", message: RAW_HTTP_MESSAGE },
  { selector: "CallExpression[callee.object.name='httpService']", message: RAW_HTTP_MESSAGE },
  // http.get(…), https.request(…)
  { selector: "CallExpression[callee.object.name=/^https?$/][callee.property.name=/^(get|request)$/]", message: RAW_HTTP_MESSAGE },
];

// Providers that were removed from the critical path. Importing them again
// brings back a paid / closed dependency (AWS, Covalent, the batch workers,
// the WebSocket poller, the CMS). The keyed NFT APIs that remain (Alchemy,
// Moralis, NFTScan) are optional and only reachable through the gateway,
// which degrades quietly without a key.
// R9  CORS reflects only the configured allow-list (R3 / G2: `origin: true`
// with `credentials: true` let any site act with the visitor's cookie). The
// origin option of enableCors / cors() must be corsOriginCallback(allowed)
// from common/guards/origin.guard.ts, never a literal (true, '*', a URL).
const CORS_ORIGIN_MESSAGE = 'CORS origin must be corsOriginCallback(allowedOrigins()) (common/guards/origin.guard.ts), not a literal: true / "*" reflects every site with credentials.';
const CORS_ORIGIN = [
  {
    selector: "CallExpression[callee.property.name='enableCors'] Property[key.name='origin'][value.type=/^(Literal|ArrayExpression|TemplateLiteral)$/]",
    message: CORS_ORIGIN_MESSAGE,
  },
  {
    selector: "CallExpression[callee.name='cors'] Property[key.name='origin'][value.type=/^(Literal|ArrayExpression|TemplateLiteral)$/]",
    message: CORS_ORIGIN_MESSAGE,
  },
];

// R10  No request data in Sequelize query structure (second review S1:
// `findAll({ order: options.sortBy })` took a query-string array as the ORDER
// BY). `order:` / `attributes:` / `group:` / `include:` of an options object
// must not be read off a request-shaped binding (dto, query, params, body,
// options, opts, filter, req, request, *Dto / *DTO) nor be such a binding:
// build them from UPPER_CASE constants or a lookup into one (`orderSortOf`,
// order-sort.ts). The request DTO side is checked by src/dto-free-form.spec.ts.
const REQUEST_BINDING = '/^(dto|query|params|body|options|opts|filter|req|request|\\w+Dto|\\w+DTO)$/';
const QUERY_STRUCTURE_KEY = '/^(order|attributes|group|include)$/';
const QUERY_STRUCTURE_MESSAGE =
  'No request data in Sequelize order / attributes / group / include (R10, S1): map request keys to UPPER_CASE constant (column, direction) pairs, e.g. orderSortOf() in api/v3/order/order-sort.ts.';
const QUERY_STRUCTURE = [
  {
    selector: `Property[key.name=${QUERY_STRUCTURE_KEY}] > MemberExpression.value[object.name=${REQUEST_BINDING}]`,
    message: QUERY_STRUCTURE_MESSAGE,
  },
  {
    selector: `Property[key.name=${QUERY_STRUCTURE_KEY}] > MemberExpression.value > MemberExpression.object[object.name=${REQUEST_BINDING}]`,
    message: QUERY_STRUCTURE_MESSAGE,
  },
  {
    selector: `Property[key.name=${QUERY_STRUCTURE_KEY}] > Identifier.value[name=${REQUEST_BINDING}]`,
    message: QUERY_STRUCTURE_MESSAGE,
  },
  {
    selector: `Property[key.name=${QUERY_STRUCTURE_KEY}] > Identifier.value[name=/^(sortBy|orderBy|sort|sortOrder)$/]`,
    message: QUERY_STRUCTURE_MESSAGE,
  },
];

const REMOVED_PROVIDERS = {
  patterns: [
    {
      group: ['**/third-party-api/covalent/**', '**/third-party-api/covalent'],
      message: 'Covalent was removed: read the chain through RpcService.',
    },
    {
      group: ['**/microservice/batch-*', '**/microservice/batch-*/**'],
      message: 'The batch-* workers were removed: the NFT poller and its whitelist range sync index assets.',
    },
    {
      group: ['**/event-poller/service/**'],
      message: 'The WebSocket / handler poller services were removed: EventPollerService is the Seaport poller.',
    },
    {
      group: ['aws-sdk', '@aws-sdk/*'],
      message: 'No AWS on the critical path.',
    },
    {
      group: ['**/third-party-api/alchemy/**', '**/third-party-api/moralis/**', '**/third-party-api/nftscan/**'],
      message: 'Keyed NFT APIs are optional and only used through core/third-party-api/gateway.',
    },
  ],
};

module.exports = {
  root: true,
  parser: '@typescript-eslint/parser',
  parserOptions: {
    project: './tsconfig.json',
    tsconfigRootDir: __dirname,
    sourceType: 'module',
  },
  plugins: ['@typescript-eslint'],
  ignorePatterns: ['dist/', 'node_modules/', '.eslintrc.cjs', 'jest*.config.js'],
  rules: {
    // R1  An un-awaited promise is how a handler error disappears, and an
    // unhandled rejection crashed the API on the first sale. Await it, or
    // attach a .catch() that logs. `void` is not accepted: it hides the error.
    '@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: false }],

    // R2  Configuration is read in one place.
    'no-restricted-properties': [
      'error',
      {
        object: 'process',
        property: 'env',
        message: 'Read configuration through @/configuration (env.ts, ConfigurationService) or ActiveChainConfig.',
      },
    ],

    // R3 order state writes, R4 address literals, R5 chain id literals, R7 SQL text, R8 raw HTTP
    // R9 CORS origin, R10 request data in Sequelize query structure
    'no-restricted-syntax': ['error', ...ORDER_STATE_WRITES, ADDRESS_LITERAL, ...CHAIN_ID_LITERAL, ...SQL_INJECTION, ...RAW_HTTP, ...CORS_ORIGIN, ...QUERY_STRUCTURE, ...ERROR_DISCLOSURE],

    // R6  removed / optional providers
    'no-restricted-imports': ['error', REMOVED_PROVIDERS],

    // R11 (review 4 U20 / U21): no console.* in server code. console output
    // bypasses the logger, which is where every line is redacted (RPC keys,
    // URLs, secrets; core/log/redact.ts): `isValidateSeaportOrdersSignature`
    // printed raw viem errors (the RPC URL) with console.error. Use a Nest
    // `Logger` (routed to AppLogger / pino in every process).
    'no-console': 'error',
  },
  overrides: [
    {
      // the configuration modules are where the environment is read
      files: ['src/configuration/**', 'src/common/utils/chain.config.ts'],
      rules: { 'no-restricted-properties': 'off' },
    },
    {
      // the statechart's own module writes order state; constants files are
      // where literals belong
      files: ['src/core/order-state/**'],
      rules: { 'no-restricted-syntax': ['error', ADDRESS_LITERAL, ...CHAIN_ID_LITERAL, ...SQL_INJECTION, ...RAW_HTTP, ...QUERY_STRUCTURE, ...ERROR_DISCLOSURE] },
    },
    {
      files: ['src/**/constants.ts', 'src/**/constants/**', 'src/common/utils/chain.config.ts', 'src/model/seeders/**'],
      rules: { 'no-restricted-syntax': ['error', ...ORDER_STATE_WRITES, ...SQL_INJECTION, ...RAW_HTTP, ...QUERY_STRUCTURE, ...ERROR_DISCLOSURE] },
    },
    {
      // Chain tables: ChainUtil names the chain ids the shared libraries know,
      // and the optional keyed NFT APIs map a chain id to their network slug.
      // Neither decides which chain this server serves (ActiveChainConfig does).
      files: [
        'src/common/utils/chain.util.ts',
        'src/core/third-party-api/alchemy/alchemy-nft-api.service.ts',
        'src/core/third-party-api/nftscan/nftscan-nft-api.service.ts',
      ],
      rules: { 'no-restricted-syntax': ['error', ...ORDER_STATE_WRITES, ADDRESS_LITERAL, ...SQL_INJECTION, ...RAW_HTTP, ...QUERY_STRUCTURE, ...ERROR_DISCLOSURE] },
    },
    {
      // R8 exceptions. The keyed NFT APIs call their own fixed host
      // (https://<network>.g.alchemy.com, https://<chain>restapi.nftscan.com,
      // MORAILS_URL) with an API key; none of them fetches a contract-supplied
      // URL. safe-fetch is the module that does the fetching.
      files: [
        // review 6, X12: the one module through which the optional keyed NFT
        // APIs (Alchemy, Moralis, NFTScan) make requests (fixed / configured
        // hosts with an API key; never a contract-supplied URL)
        'src/core/third-party-api/gateway/provider-fetch.ts',
      ],
      rules: { 'no-restricted-syntax': ['error', ...ORDER_STATE_WRITES, ADDRESS_LITERAL, ...SQL_INJECTION, ...QUERY_STRUCTURE, ...ERROR_DISCLOSURE] },
    },
    {
      files: ['src/core/third-party-api/moralis/moralis-nft-api.service.ts', 'src/common/safe-fetch/safe-fetch.ts'],
      rules: { 'no-restricted-syntax': ['error', ...ORDER_STATE_WRITES, ADDRESS_LITERAL, ...CHAIN_ID_LITERAL, ...SQL_INJECTION, ...QUERY_STRUCTURE, ...ERROR_DISCLOSURE] },
    },
    {
      // the gateway and the module that provides it are the only users of the keyed NFT APIs
      files: ['src/core/third-party-api/gateway/**', 'src/core/core.module.ts', 'src/core/third-party-api/{alchemy,moralis,nftscan}/**'],
      rules: {
        'no-restricted-imports': [
          'error',
          { patterns: REMOVED_PROVIDERS.patterns.filter((p) => !p.group[0].includes('alchemy')) },
        ],
      },
    },
    {
      // Tests set up the database by hand (fixtures in states the code can not
      // reach, trigger tests that must try the forbidden write) and read the
      // test database's connection from the environment.
      files: ['src/**/*.spec.ts', 'src/**/*.dbtest.ts', 'src/test-support/**'],
      rules: { 'no-restricted-properties': 'off', 'no-restricted-syntax': 'off', 'no-console': 'off' },
    },
  ],
};
