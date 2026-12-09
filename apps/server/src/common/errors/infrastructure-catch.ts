/**
 * Review 8, class rule A2 — the static scan behind
 * `infrastructure-catch.a2.spec.ts` (kept apart so that the spec can also
 * run it on snippets: "the guard sees what it is meant to see").
 *
 * For every `catch` clause and every `.catch(callback)` in the decision /
 * derived-data paths ({@link A2_SCOPE}) it reports the ones that
 *   (0) can see an I/O failure at all: a `try` block that awaits nothing
 *       (a parse, a hash) is not looked at;
 *   (a) do not let an infrastructure error through first - no call of a
 *       classifier (`rethrowInfrastructure`, `isInfrastructureError`,
 *       `asUnavailable`, `isTransientError`, `isRedisUnavailable`,
 *       `isPostgresUnavailable`, `isContractRevert` / `isRevert`,
 *       `isNodeFailure`), no `instanceof` narrowing, no `if (…caught
 *       error…) throw`, and the clause does not end by throwing (or by
 *       `return Promise.reject(error)`); and
 *   (b) then reach a verdict: write state (a Sequelize / repository / cache
 *       write, an order-state transition, a raw query), assign a value (null
 *       a pointer, set "unknown" / a default owner - keeping the error itself
 *       for a later rethrow, `lastError = error`, is not one), or return a
 *       value, or throw a 4xx ("your request is wrong": a DB outage while
 *       looking a currency up is not "currency not found") - for
 *       a `.catch` callback, an expression body that is not a call (a log
 *       line) counts as returning a value.
 * Nested functions inside the clause are not looked into (they run later,
 * if at all).
 */
import * as ts from 'typescript';

/** directories (relative to apps/server/src) the rule covers */
export const A2_SCOPE = [
  'core/order-state/',
  'core/dao/',
  'core/order-shape/',
  'api/v3/order/',
  'api/v3/auth/',
  'api/v3/collection/',
  'api/v3/asset/',
  'tasks/',
  'microservice/',
];

const CLASSIFIERS = new Set([
  'rethrowInfrastructure',
  'isInfrastructureError',
  'asUnavailable',
  'isTransientError',
  'isRedisUnavailable',
  'isPostgresUnavailable',
  'isContractRevert',
  'isRevert',
  'isNodeFailure',
  'asStateStoreError',
  'isRpcUnreachable',
]);

/** method names whose call writes state (database, state store, cache) */
const WRITES = new Set([
  'save',
  'update',
  'create',
  'bulkCreate',
  'destroy',
  'upsert',
  'increment',
  'decrement',
  'query',
  'transition',
  'setCache',
  'setIfAbsent',
  'delCache',
  'set',
  'del',
  'hset',
  'incr',
  'expire',
  'refreshDerived',
  'refreshBestOrders',
]);

export type CatchHit = {
  /** path relative to apps/server/src */
  file: string;
  line: number;
  /** stable key: `<file>#<enclosing function>#<n-th catch in it>` */
  key: string;
  verdict: string;
  text: string;
};

const enclosingName = (node: ts.Node): string => {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if (
      (ts.isMethodDeclaration(n) || ts.isFunctionDeclaration(n) || ts.isGetAccessor(n)) &&
      n.name
    ) {
      const owner = n.parent && ts.isClassLike(n.parent) && n.parent.name ? `${n.parent.name.text}.` : '';
      return `${owner}${n.name.getText()}`;
    }
    if (ts.isConstructorDeclaration(n)) {
      const owner = ts.isClassLike(n.parent) && n.parent.name ? `${n.parent.name.text}.` : '';
      return `${owner}constructor`;
    }
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer &&
        (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer)) &&
        ts.isVariableStatement(n.parent?.parent) ) {
      return n.name.text;
    }
  }
  return '<module>';
};

const isFunctionLike = (n: ts.Node) =>
  ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) ||
  ts.isMethodDeclaration(n);

/** visits `node` and its descendants, not entering nested functions */
const walk = (node: ts.Node, visit: (n: ts.Node) => void) => {
  visit(node);
  node.forEachChild((child) => {
    if (isFunctionLike(child)) return;
    walk(child, visit);
  });
};

const calleeName = (call: ts.CallExpression): string | undefined => {
  const e = call.expression;
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  return undefined;
};

const mentions = (node: ts.Node, name: string | undefined): boolean => {
  if (!name) return false;
  let found = false;
  const look = (n: ts.Node) => {
    if (found) return;
    if (ts.isIdentifier(n) && n.text === name) found = true;
    n.forEachChild(look);
  };
  look(node);
  return found;
};

const containsThrow = (node: ts.Node): boolean => {
  let found = false;
  walk(node, (n) => {
    if (ts.isThrowStatement(n)) found = true;
  });
  return found;
};

/** does the body let infrastructure errors through (classifier, narrowing, rethrow)? */
const narrows = (body: ts.Node, errorName: string | undefined): boolean => {
  let ok = false;
  walk(body, (n) => {
    if (ok) return;
    if (ts.isCallExpression(n) && CLASSIFIERS.has(calleeName(n) ?? '')) ok = true;
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword) ok = true;
    if (ts.isIfStatement(n) && mentions(n.expression, errorName) && containsThrow(n.thenStatement)) ok = true;
  });
  // a clause that ends by throwing (or by returning a rejection) decides nothing
  if (ts.isBlock(body) && body.statements.length > 0) {
    const last = body.statements[body.statements.length - 1];
    if ((ts.isThrowStatement(last) && !isClientError(last.expression) && !dropsCause(last.expression, errorName)) || isRejection(last)) ok = true;
  }
  if (!ts.isBlock(body) && ts.isCallExpression(body) && calleeName(body) === 'reject') ok = true;
  return ok;
};

const CLIENT_ERRORS = new Set([
  'BadRequestException',
  'NotFoundException',
  'ForbiddenException',
  'UnauthorizedException',
  'ConflictException',
  'UnprocessableEntityException',
]);
const CLIENT_STATUS = /^(4\d\d|HttpStatus\.(BAD_REQUEST|NOT_FOUND|FORBIDDEN|UNAUTHORIZED|CONFLICT|UNPROCESSABLE_ENTITY|GONE))$/;

/** `new HttpException(…, 4xx)` / `new BadRequestException(…)`: "the request is wrong" - a verdict */
const isClientError = (expression: ts.Expression | undefined): boolean => {
  if (!expression || !ts.isNewExpression(expression)) return false;
  const name = expression.expression.getText();
  if (CLIENT_ERRORS.has(name)) return true;
  const status = expression.arguments?.[1];
  return name === 'HttpException' && !!status && CLIENT_STATUS.test(status.getText().trim());
};

/**
 * `throw new Error('Currency not found')` in a catch: a new error that does
 * not carry the caught one (as argument or `cause`) loses its type - an
 * outage becomes whatever the caller makes of a plain error (a 400 at
 * POST orders). A 5xx HttpException is not that (it says "unavailable").
 */
const dropsCause = (expression: ts.Expression | undefined, errorName: string | undefined): boolean => {
  if (!expression || !ts.isNewExpression(expression)) return false;
  if (mentions(expression, errorName)) return false;
  const name = expression.expression.getText();
  if (/^(ServiceUnavailableException|InternalServerErrorException|StateStoreUnavailableError|InfrastructureUnavailableError|TransientError|TransientRpcError)$/.test(name)) return false;
  const status = expression.arguments?.[1]?.getText().trim() ?? '';
  if (name === 'HttpException' && /^(5\d\d|HttpStatus\.(SERVICE_UNAVAILABLE|INTERNAL_SERVER_ERROR|BAD_GATEWAY|GATEWAY_TIMEOUT))$/.test(status)) return false;
  return !isClientError(expression);
};

/** `return Promise.reject(error)`: the same as a rethrow */
const isRejection = (statement: ts.Statement): boolean =>
  ts.isReturnStatement(statement) &&
  !!statement.expression &&
  ts.isCallExpression(statement.expression) &&
  calleeName(statement.expression) === 'reject';

/** does the try block wait for anything (only then can an I/O failure reach the catch)? */
const awaits = (block: ts.Block): boolean => {
  let found = false;
  walk(block, (n) => {
    if (ts.isAwaitExpression(n)) found = true;
    if (ts.isForOfStatement(n) && n.awaitModifier) found = true;
  });
  return found;
};

/** the first verdict the body reaches, or undefined */
const verdictOf = (body: ts.Node, callback: boolean, errorName?: string): string | undefined => {
  if (callback && !ts.isBlock(body)) {
    // `.catch(() => value)`: the value is the answer
    if (ts.isCallExpression(body) || ts.isAwaitExpression(body)) {
      const call = ts.isAwaitExpression(body) ? body.expression : body;
      if (ts.isCallExpression(call) && WRITES.has(calleeName(call) ?? '')) {
        return `writes (${calleeName(call)})`;
      }
      return undefined;
    }
    if (ts.isVoidExpression(body)) return undefined;
    return `returns ${body.getText().slice(0, 40)}`;
  }
  let verdict: string | undefined;
  walk(body, (n) => {
    if (verdict) return;
    if (ts.isThrowStatement(n) && isClientError(n.expression)) {
      verdict = `throws a 4xx (${n.expression.getText().replace(/\s+/g, ' ').slice(0, 50)})`;
    } else if (ts.isThrowStatement(n) && dropsCause(n.expression, errorName)) {
      verdict = `throws a new error without the cause (${n.expression.getText().replace(/\s+/g, ' ').slice(0, 50)})`;
    } else if (ts.isReturnStatement(n) && n.expression) {
      verdict = `returns ${n.expression.getText().slice(0, 40)}`;
    } else if (ts.isCallExpression(n) && WRITES.has(calleeName(n) ?? '')) {
      verdict = `writes (${calleeName(n)})`;
    } else if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      n.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
      // keeping the error for a later rethrow (`lastError = error`) decides nothing
      !(ts.isIdentifier(n.right) && n.right.text === errorName)
    ) {
      verdict = `assigns ${n.left.getText().slice(0, 30)} = ${n.right.getText().slice(0, 30)}`;
    }
  });
  return verdict;
};

/** every catch of `source` (path relative to src) that converts an error into a verdict */
export const scanCatches = (file: string, text: string): CatchHit[] => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2020, true);
  const hits: CatchHit[] = [];
  const ordinal = new Map<string, number>();
  const report = (node: ts.Node, verdict: string) => {
    const fn = enclosingName(node);
    const n = (ordinal.get(fn) ?? 0) + 1;
    ordinal.set(fn, n);
    hits.push({
      file,
      line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
      key: `${file}#${fn}#${n}`,
      verdict,
      text: node.getText().split('\n')[0].slice(0, 100),
    });
  };
  const count = (node: ts.Node) => {
    // every catch counts toward the ordinal, reported or not
    const fn = enclosingName(node);
    return fn;
  };
  const visit = (node: ts.Node) => {
    if (ts.isCatchClause(node)) {
      const name =
        node.variableDeclaration && ts.isIdentifier(node.variableDeclaration.name)
          ? node.variableDeclaration.name.text
          : undefined;
      // a try block that awaits nothing can not see an I/O failure
      const tryBlock = (node.parent as ts.TryStatement).tryBlock;
      const verdict =
        !awaits(tryBlock) || narrows(node.block, name) ? undefined : verdictOf(node.block, false, name);
      if (verdict) report(node, verdict);
      else bump(count(node));
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'catch' &&
      node.arguments.length === 1 &&
      (ts.isArrowFunction(node.arguments[0]) || ts.isFunctionExpression(node.arguments[0]))
    ) {
      const callback = node.arguments[0] as ts.ArrowFunction | ts.FunctionExpression;
      const param = callback.parameters[0];
      const name = param && ts.isIdentifier(param.name) ? param.name.text : undefined;
      const verdict = narrows(callback.body, name) ? undefined : verdictOf(callback.body, true, name);
      if (verdict) report(node, verdict);
      else bump(count(node));
    }
    node.forEachChild(visit);
  };
  const bump = (fn: string) => ordinal.set(fn, (ordinal.get(fn) ?? 0) + 1);
  visit(source);
  return hits;
};
