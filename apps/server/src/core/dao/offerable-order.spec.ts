/**
 * Review 4, U4 / B3 — the guard of the ONE "offerable order" definition
 * (core/dao/offerable-order.ts). It replaces the T17 guard of review 3
 * (core/order-state/shape-failing.spec.ts), which looked only at backtick
 * strings containing `status = 'active'` and so missed `is_fillable = true`
 * in SQL and every Sequelize `where` on the SeaportOrder model.
 *
 * It parses every non-test source file of the server (TypeScript compiler
 * API) and reports each
 *   - SQL text (string or template, the `${…}` parts left out) that filters
 *     `seaport_order` by `status`, `is_fillable` or `shape_failing`
 *     — any text with `is_fillable` / `shape_failing`, and any text with a
 *     `status` comparison that names `seaport_order`, `"SeaportOrder"` or an
 *     alias `so` / `*_so`;
 *   - object property `isFillable` / `shapeFailing` with a boolean or
 *     computed value, or an element write `x['isFillable'] = …`
 *     (a Sequelize `where` on SeaportOrder / SeaportOrderAsset);
 *   - object property `status` whose value is an order state
 *     (`'active'`, `'unfunded'`, … or `OrderState.X`), directly or in
 *     `[Op.in]` / `[Op.ne]` …;
 * and fails unless the hit is in EXEMPT below with a reason. A read of
 * fillable orders does not filter by hand: it writes `${OFFERABLE_SO_SQL}` /
 * `${offerableSql(alias)}` / `offerableWhere(…)`, which this scan does not
 * report because the condition is inside `${…}` or a call.
 */
import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative } from 'path';
import * as ts from 'typescript';
import { offerableSql, OFFERABLE_SO_SQL } from './offerable-order';

const ROOT = join(__dirname, '../..');

const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return name === 'node_modules' || name === 'test-support' ? [] : sources(path);
    }
    return name.endsWith('.ts') && !/\.(spec|dbtest|e2e-spec|d)\.ts$/.test(name)
      ? [path]
      : [];
  });

const ORDER_STATES = [
  'active',
  'unfunded',
  'expired',
  'disabled',
  'invalidated',
  'filled',
  'cancelled',
];

/** a filter on the order state columns in SQL text */
// a comparison, or a table-qualified use (`so.shape_failing` as a boolean);
// not a log message that names the column
const SQL_FLAG =
  /\b(is_fillable|shape_failing)\b"?\s*(=|<>|!=|\bIS\b)|\w"?\."?(is_fillable|shape_failing)\b/i;
const SQL_STATUS = /\bstatus\b"?\s*(=|<>|!=|\bIN\b|\bNOT\s+IN\b|\bIS\b)/i;
const SQL_ORDER_TABLE = /\bseaport_order\b(?!_)|"SeaportOrder"|\b\w*_so\.|\bso\./i;

export type Hit = {
  file: string;
  line: number;
  kind: string;
  text: string;
  context: string;
};

/** the static text of a string / template, `${…}` replaced by `${}` */
const staticText = (node: ts.Node): string | undefined => {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isTemplateExpression(node)) {
    return [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join('${}');
  }
  return undefined;
};

const propName = (name: ts.PropertyName): string | undefined =>
  ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : undefined;

const isOrderStateValue = (node: ts.Expression, src: ts.SourceFile): boolean => {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return ORDER_STATES.includes(node.text);
  }
  if (ts.isPropertyAccessExpression(node)) {
    return /^(OrderState|OrderStatus)\./.test(node.getText(src));
  }
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.some((e) => isOrderStateValue(e as ts.Expression, src));
  }
  if (ts.isObjectLiteralExpression(node)) {
    // { [Op.in]: [...] }, { [Op.ne]: 'active' }
    return node.properties.some(
      (p) => ts.isPropertyAssignment(p) && isOrderStateValue(p.initializer, src),
    );
  }
  return false;
};

export const scan = (file: string, text: string): Hit[] => {
  const src = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const hits: Hit[] = [];
  const add = (node: ts.Node, kind: string) =>
    hits.push({
      file: relative(ROOT, file),
      line: src.getLineAndCharacterOfPosition(node.getStart(src)).line + 1,
      kind,
      text: node.getText(src).replace(/\s+/g, ' '),
      // a property: the whole object it is in (exemptions name a sibling)
      context: (ts.isPropertyAssignment(node) ? node.parent : node)
        .getText(src)
        .replace(/\s+/g, ' '),
    });

  const visit = (node: ts.Node) => {
    const sql = staticText(node);
    if (sql !== undefined) {
      if (SQL_FLAG.test(sql)) {
        add(node, 'sql:flag');
      } else if (SQL_STATUS.test(sql) && SQL_ORDER_TABLE.test(sql)) {
        add(node, 'sql:status');
      }
    }
    if (ts.isPropertyAssignment(node)) {
      const name = propName(node.name);
      if (name === 'isFillable' || name === 'shapeFailing' || name === 'is_fillable') {
        // a mapping `isFillable: order.isFillable` copies a value into a
        // response; a literal, a variable or an expression filters / writes
        if (!ts.isPropertyAccessExpression(node.initializer)) {
          add(node, 'where:flag');
        }
      }
      if (name === 'status' && isOrderStateValue(node.initializer, src)) {
        add(node, 'where:status');
      }
    }
    // `where['isFillable'] = …`, `where.isFillable = …`
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const key = ts.isElementAccessExpression(node.left)
        ? ts.isStringLiteral(node.left.argumentExpression)
          ? node.left.argumentExpression.text
          : undefined
        : ts.isPropertyAccessExpression(node.left)
          ? node.left.name.text
          : undefined;
      if (
        key !== undefined &&
        ['isFillable', 'shapeFailing', 'status'].includes(key) &&
        (key !== 'status' || isOrderStateValue(node.right, src))
      ) {
        add(node, 'where:flag');
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(src);
  return hits;
};

/**
 * Hits that are not reads of fillable orders, each with its reason. Keyed by
 * file and a piece of the hit's text (line numbers drift).
 */
const EXEMPT: { file: string; text: string; why: string }[] = [
  // the definition itself
  {
    file: 'core/dao/offerable-order.ts',
    text: '',
    why: 'the one definition of an offerable order',
  },
  {
    file: 'core/order-state/shape-failing.ts',
    text: '',
    why: 'the shape mark fragments; superseded by offerable-order.ts, kept for the order-state writer',
  },
  // the statechart and its writer: transitions select by state, they do not
  // read fillable orders (verification/statechart-order.md)
  {
    file: 'core/order-state/order-state.ts',
    text: 'isFillable: state === OrderState.ACTIVE',
    why: 'derives the flag columns of a state (the writer)',
  },
  {
    file: 'core/order-state/order-state.service.ts',
    text: 'is_fillable = :isFillable',
    why: 'the one writer of the state columns (UPDATE … SET)',
  },
  {
    file: 'core/order-state/order-state.service.ts',
    text: "status IN ('active', 'unfunded')",
    why: 'transitions of open orders (T9 revalidate / T10 expire) select both open states',
  },
  {
    file: 'core/order-state/order-state.service.ts',
    text: 'SET shape_failing',
    why: 'markShapeFailing: the one writer of the shape mark',
  },
  {
    file: 'core/order-state/order-state.service.ts',
    text: 'AND status IN (:sources)',
    why: 'T8 counter increment: cancels every order in a state that may enter `cancelled`',
  },
  {
    file: 'core/order-state/order-state.service.ts',
    text: 'AND status = :current RETURNING id',
    why: 'optimistic write of a transition (version + current state)',
  },
  {
    file: 'core/order-state/order-state.service.ts',
    text: "AND so.status IN ('active', 'unfunded')",
    why: 'T9: open listings of an asset to re-derive after a transfer (both open states)',
  },
  {
    file: 'core/order-state/order-state.service.ts',
    text: "status = 'unfunded'",
    why: 'review 8 Z6: counts a maker\'s open UNFUNDED orders (the per-maker cap of POST orders), not offerable ones',
  },
  {
    file: 'core/order-shape/order-shape-sweep.service.ts',
    text: 'status: [OrderState.ACTIVE, OrderState.UNFUNDED]',
    why: 'the shape sweep re-checks every OPEN order (both open states), it does not show them',
  },
  // order.service.ts: writes and reads that are not "fillable" reads
  {
    file: 'api/v3/order/order.service.ts',
    text: 'status: OrderState.ACTIVE, isFillable: true, isCancelled: false, isExpired: false, isValidated: false',
    why: 'INSERT of a new order in its initial state (create payload, not a filter)',
  },
  {
    file: 'api/v3/order/order.service.ts',
    text: 'isFillable: items ? orderAsset.isFillable : false',
    why: 'review 7 Y2: response mapping (not a filter) - an order whose signed item order is unknown is served with no Seaport parameters and not fillable',
  },
  {
    file: 'api/v3/order/order.service.ts',
    text: "orderWhereCondition['status'] = OrderState.FILLED",
    why: 'history filter `isFulfilled`: filled orders, not offerable ones',
  },
  {
    file: 'api/v3/order/order.service.ts',
    text: 'status: [OrderState.ACTIVE, OrderState.UNFUNDED]',
    why: 'open orders: T9 (c) revalidation candidates, and a maker\'s own open orders (unfunded shown to the maker)',
  },
];

let cached: Hit[] | undefined;
const allHits = () =>
  (cached ??= sources(ROOT).flatMap((file) => scan(file, readFileSync(file, 'utf8'))));

const exemptionOf = (hit: Hit) =>
  EXEMPT.find((e) => hit.file === e.file && hit.context.includes(e.text));

describe('U4 / B3: every read of fillable orders uses core/dao/offerable-order', () => {
  it('the definition: active, started, not past its end time, not shape-failing', () => {
    expect(OFFERABLE_SO_SQL).toBe(offerableSql('so'));
    expect(offerableSql('so')).toMatch(/"so"\."status" = 'active'/);
    expect(offerableSql('so')).toMatch(/"so"\."end_time" > /);
    // review 4 (orchestrator default, not yet confirmed by the product
    // owner): an order whose start time has not come is not offered yet
    expect(offerableSql('so')).toMatch(/"so"\."start_time" <= /);
    expect(offerableSql('so')).toMatch(/"so"\."shape_failing" = false/);
    // review 7 Y2: every item carries its signed position (item_index); an
    // order whose signed item order is unknown (stored before 202612070004
    // and not, or not yet, repaired) can not be filled as stored
    expect(offerableSql('so')).toMatch(
      /NOT EXISTS \(SELECT 1 FROM seaport_order_asset \w+ WHERE \w+\.seaport_order_id = "so"\."id" AND \w+\.item_index IS NULL\)/,
    );
  });

  it('the scan finds the hand-written filters it is meant to find', () => {
    const sample = [
      "const a = `SELECT 1 FROM seaport_order so WHERE so.status = 'active'`;",
      "const b = 'x.is_fillable = true';",
      'const c = { where: { isFillable: true } };',
      "const d = { where: { status: 'active' } };",
      "const e = { where: { status: { [Op.in]: ['active', 'unfunded'] } } };",
      "w['isFillable'] = opt.isFillable; w.isFillable = true;",
      'const ok1 = `SELECT 1 FROM seaport_order so WHERE ${OFFERABLE_SO_SQL}`;',
      'const ok2 = { where: offerableWhere({ chainId }) };',
      'const ok3 = { isFillable: order.isFillable };',
      "const ok4 = { where: { status: 'ACTIVE' } };",
    ].join('\n');
    const kinds = scan(join(ROOT, 'sample.ts'), sample).map((h) => `${h.line}:${h.kind}`);
    expect(kinds).toEqual([
      '1:sql:status',
      '2:sql:flag',
      '3:where:flag',
      '4:where:status',
      '5:where:status',
      '6:where:flag',
      '6:where:flag',
    ]);
  });

  it('no query of seaport_order filters by state by hand (outside the exempt list)', () => {
    const hits = allHits();
    const offending = hits
      .filter((h) => !exemptionOf(h))
      .map((h) => `${h.file}:${h.line} [${h.kind}] ${h.text.slice(0, 160)}`);
    expect(offending).toEqual([]);
  });

  it('every exemption still matches something (no stale entries)', () => {
    const hits = allHits();
    const stale = EXEMPT.filter(
      (e) => !hits.some((h) => h.file === e.file && h.context.includes(e.text)),
    ).map((e) => `${e.file}: ${e.text}`);
    expect(stale).toEqual([]);
  });
});
