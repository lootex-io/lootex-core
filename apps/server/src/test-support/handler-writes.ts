import * as path from 'path';
import * as ts from 'typescript';
import { classifySql } from '@/common/read-only/sql-statement';
import { classifyRedis } from '@/common/read-only/redis-command';

/**
 * Static check for public-endpoints.spec.ts: which writes a controller
 * handler can reach (second review S5, rebuilt for third review T3).
 *
 * It resolves calls with the TypeScript type checker over the whole server
 * (tsconfig.json), so it follows what the code calls, not names:
 *   - methods of `this`, of injected dependencies, of local variables and
 *     of base classes (inherited methods), and free functions
 *     (`inBackground(...)`, helpers in other files), without depth limit;
 *   - functions passed by reference (`.then(this.x)`) and every callback
 *     written inside a reached body;
 *   - method decorators (`@Cacheable`, `@CacheOrQueue`, ...: the factory's
 *     body is reached code) and `@UseInterceptors(X)` on the handler or its
 *     class (X.intercept);
 *   - it keeps going after a write: everything below a write is reached too.
 * A call that ends outside the server's sources is classified:
 *   - Sequelize model / query-interface writes (create, bulkCreate, update,
 *     destroy, upsert, increment, decrement, restore, truncate, save,
 *     findOrCreate, ...) with the model's table; `sequelize.query` with the
 *     SQL text classified like the runtime guard does (unknown text = write);
 *   - ioredis / cache-manager writes (anything not a read command), bull
 *     queue adds, Express cookie writes.
 * A call it can not resolve (an `any` receiver) is a write when its name is
 * one of UNRESOLVED_WRITE. CacheService.setCache is cache population, the one
 * write every GET may do (the runtime guard's DEFAULT_ALLOWED_WRITES).
 *
 * Known limits (handler-writes.spec.ts and verification/public-endpoints.md):
 * a method called through an interface or an abstract method resolves to
 * the declaration without a body (reported as `unresolved` when its name is
 * write-like); calls made by code outside src (Nest, libraries) to our
 * callbacks are not followed; dynamic property names are not resolved.
 */

/** Names of service methods no GET may reach, whatever its declaration. */
export const NEVER_ON_GET =
  /^(cookie|clearCookie|destroy|delete|remove|disable|cancel|delCache|delByPattern|syncCollection|updateAssetsByQueue|truncate)/;

/** Sequelize methods that write. */
const SEQUELIZE_WRITES = new Set([
  'create', 'bulkCreate', 'update', 'destroy', 'upsert', 'increment',
  'decrement', 'restore', 'truncate', 'save', 'findOrCreate',
  'findCreateFind', 'drop', 'sync', 'insert', 'bulkInsert', 'bulkUpdate',
  'bulkDelete', 'delete', 'upsertQuery',
]);

/** Write-like names of calls whose target is unknown (`any`). */
export const UNRESOLVED_WRITE =
  /^(create|bulkCreate|update|upsert|destroy|save|increment|decrement|restore|truncate|findOrCreate|findCreateFind|query|set|setex|psetex|mset|hset|hmset|hdel|del|unlink|expire|pexpire|incr|incrby|decr|decrby|lpush|rpush|lpop|rpop|sadd|srem|zadd|zrem|publish|eval|evalsha|add|addBulk|insert|delete|remove|cookie|clearCookie)$/;

/**
 * The one allowed write: cache population - CacheService.setCache (the
 * state store's best-effort keys) and, review 7 Y1, ResponseCacheService.setCache
 * (the evictable cache store; one SET ... EX of exactly its key, like the
 * runtime guard's DEFAULT_ALLOWED_WRITES).
 */
const CACHE_POPULATION = new Set(['CacheService.setCache', 'ResponseCacheService.setCache']);

export type WriteKind = 'db' | 'redis' | 'queue' | 'cookie' | 'unresolved';

export type WriteHit = {
  kind: WriteKind;
  /** functions of src on the way, handler first */
  path: string[];
  /** the call, as written (`Collection.findOrCreate`, `queue.add`, ...) */
  call: string;
  /** the called method's name */
  name: string;
  /** tables written (db), `*` when unknown */
  tables: string[];
  /** source position of the call */
  at: string;
};

export const formatHit = (h: WriteHit) =>
  `${h.path.join(' > ')} -> ${h.call}${h.tables.length ? ` [${h.tables.join(', ')}]` : ''} (${h.kind}, ${h.at})`;

type Analysis = {
  program: ts.Program;
  checker: ts.TypeChecker;
  srcDir: string;
  classes: Map<string, ts.ClassDeclaration>;
};

let cached: Analysis | undefined;

/** The server's sources as one TypeScript program (built once per process). */
export const loadProgram = (srcDir: string): Analysis => {
  if (cached && cached.srcDir === srcDir) return cached;
  const configPath = path.resolve(srcDir, '../tsconfig.json');
  const parsed = ts.getParsedCommandLineOfConfigFile(
    configPath,
    {},
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined },
  );
  const rootNames = (parsed?.fileNames ?? []).filter(
    (f) => !/\.(spec|dbtest)\.ts$/.test(f),
  );
  const program = ts.createProgram(rootNames, {
    ...(parsed?.options ?? {}),
    noEmit: true,
  });
  const checker = program.getTypeChecker();
  const classes = new Map<string, ts.ClassDeclaration>();
  for (const sf of program.getSourceFiles()) {
    if (!isOwnFile(sf.fileName, srcDir)) continue;
    for (const node of sf.statements) {
      if (ts.isClassDeclaration(node) && node.name && !classes.has(node.name.text)) {
        classes.set(node.name.text, node);
      }
    }
  }
  cached = { program, checker, srcDir, classes };
  return cached;
};

const isOwnFile = (file: string, srcDir: string) =>
  path.resolve(file).startsWith(path.resolve(srcDir) + path.sep) &&
  !file.endsWith('.d.ts');

type FnLike = ts.FunctionLikeDeclaration & { body?: ts.Node };

const nameOf = (node: ts.Node): string => {
  if (ts.isMethodDeclaration(node) || ts.isGetAccessor(node) || ts.isPropertyDeclaration(node)) {
    const cls = node.parent;
    const owner =
      ts.isClassDeclaration(cls) && cls.name ? cls.name.text : '(class)';
    return `${owner}.${node.name.getText()}`;
  }
  if (ts.isFunctionDeclaration(node) && node.name) return node.name.text;
  if (ts.isVariableDeclaration(node)) return node.name.getText();
  if (ts.isConstructorDeclaration(node)) {
    const cls = node.parent;
    return `${ts.isClassDeclaration(cls) && cls.name ? cls.name.text : '(class)'}.constructor`;
  }
  if (
    (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
    node.parent &&
    (ts.isVariableDeclaration(node.parent) ||
      ts.isPropertyDeclaration(node.parent) ||
      ts.isPropertyAssignment(node.parent))
  ) {
    return nameOf(
      ts.isPropertyAssignment(node.parent)
        ? node.parent.name
        : node.parent,
    );
  }
  if (ts.isIdentifier(node)) return node.text;
  return '(function)';
};

/** The code a declaration stands for, if it is ours and has a body. */
const bodyOf = (decl: ts.Declaration | undefined): ts.Node | undefined => {
  if (!decl) return undefined;
  if (
    (ts.isMethodDeclaration(decl) ||
      ts.isFunctionDeclaration(decl) ||
      ts.isGetAccessor(decl) ||
      ts.isConstructorDeclaration(decl) ||
      ts.isArrowFunction(decl) ||
      ts.isFunctionExpression(decl)) &&
    (decl as FnLike).body
  ) {
    return decl;
  }
  if (
    (ts.isVariableDeclaration(decl) || ts.isPropertyDeclaration(decl)) &&
    decl.initializer &&
    (ts.isArrowFunction(decl.initializer) ||
      ts.isFunctionExpression(decl.initializer))
  ) {
    return decl;
  }
  return undefined;
};

const tableOfClass = (decl: ts.Declaration | undefined): string | undefined => {
  if (!decl || !ts.isClassDeclaration(decl)) return undefined;
  for (const d of ts.getDecorators(decl) ?? []) {
    if (!ts.isCallExpression(d.expression)) continue;
    if (d.expression.expression.getText() !== 'Table') continue;
    const arg = d.expression.arguments[0];
    if (arg && ts.isObjectLiteralExpression(arg)) {
      for (const p of arg.properties) {
        if (
          ts.isPropertyAssignment(p) &&
          p.name.getText() === 'tableName' &&
          ts.isStringLiteralLike(p.initializer)
        ) {
          return p.initializer.text;
        }
      }
    }
  }
  return undefined;
};

/** Text of a SQL argument: a literal, a template, or a const initialised to one. */
const sqlText = (
  checker: ts.TypeChecker,
  arg: ts.Expression | undefined,
  depth = 0,
): string | undefined => {
  if (!arg || depth > 20) return undefined;
  if (ts.isStringLiteralLike(arg)) return arg.text;
  if (ts.isTemplateExpression(arg)) {
    // a substitution that is not a constant string (a WHERE list, an
    // ORDER BY built from an allow-list) is left out; the runtime guard sees
    // the final text. When the statement itself starts with an unknown
    // substitution, its kind is unknown.
    if (
      arg.head.text.trim() === '' &&
      sqlText(checker, arg.templateSpans[0].expression, depth + 1) === undefined
    ) {
      return undefined;
    }
    return (
      arg.head.text +
      arg.templateSpans
        .map(
          (s) =>
            ` ${sqlText(checker, s.expression, depth + 1) ?? ''} ${s.literal.text}`,
        )
        .join('')
    );
  }
  if (
    ts.isBinaryExpression(arg) &&
    arg.operatorToken.kind === ts.SyntaxKind.PlusToken
  ) {
    return `${sqlText(checker, arg.left, depth + 1) ?? ''}${sqlText(checker, arg.right, depth + 1) ?? ''}`;
  }
  if (ts.isParenthesizedExpression(arg)) {
    return sqlText(checker, arg.expression, depth + 1);
  }
  if (ts.isCallExpression(arg)) {
    // a local SQL builder: the texts of all its returns, as one script
    const sym = resolveSymbol(checker, arg.expression);
    const decl = sym?.valueDeclaration;
    const fn =
      decl && ts.isVariableDeclaration(decl) ? decl.initializer : decl;
    if (fn && (ts.isArrowFunction(fn) || ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn)) && fn.body) {
      if (!ts.isBlock(fn.body)) return sqlText(checker, fn.body, depth + 1);
      const texts: (string | undefined)[] = [];
      const collect = (n: ts.Node) => {
        if (ts.isReturnStatement(n) && n.expression) {
          texts.push(sqlText(checker, n.expression, depth + 1));
        } else if (!ts.isFunctionLike(n)) {
          ts.forEachChild(n, collect);
        }
      };
      collect(fn.body);
      return texts.length && !texts.includes(undefined)
        ? texts.join(';\n')
        : undefined;
    }
  }
  if (ts.isIdentifier(arg)) {
    const sym = checker.getSymbolAtLocation(arg);
    const decl = sym?.valueDeclaration;
    if (decl && ts.isVariableDeclaration(decl)) {
      return sqlText(checker, decl.initializer, depth + 1);
    }
  }
  if (ts.isObjectLiteralExpression(arg)) {
    const q = arg.properties.find(
      (p) => ts.isPropertyAssignment(p) && p.name.getText() === 'query',
    ) as ts.PropertyAssignment | undefined;
    return sqlText(checker, q?.initializer, depth + 1);
  }
  return undefined;
};

const resolveSymbol = (checker: ts.TypeChecker, node: ts.Node) => {
  let sym = checker.getSymbolAtLocation(node);
  if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
  return sym;
};

/** All writes reachable from `className.method`. */
export const writesReachable = (
  analysis: Analysis,
  className: string,
  method: string,
): WriteHit[] => {
  const { checker, srcDir, classes } = analysis;
  const cls = classes.get(className);
  const start = cls?.members.find(
    (m) => ts.isMethodDeclaration(m) && m.name.getText() === method,
  ) as ts.MethodDeclaration | undefined;
  if (!cls || !start) {
    throw new Error(`handler-writes: ${className}.${method} not found`);
  }
  const hits = new Map<string, WriteHit>();
  const seen = new Set<ts.Node>();
  const own = (d: ts.Node | undefined) =>
    !!d && isOwnFile(d.getSourceFile().fileName, srcDir);

  const hit = (
    kind: WriteKind,
    pathHere: string[],
    call: ts.CallExpression,
    name: string,
    tables: string[] = [],
  ) => {
    const sf = call.getSourceFile();
    const { line } = sf.getLineAndCharacterOfPosition(call.getStart());
    const at = `${path.relative(srcDir, sf.fileName)}:${line + 1}`;
    const key = `${at}|${call.getStart()}`;
    if (hits.has(key)) return;
    hits.set(key, {
      kind,
      path: pathHere,
      call: call.expression.getText().replace(/\s+/g, ''),
      name,
      tables,
      at,
    });
  };

  const visitInterceptors = (args: readonly ts.Expression[], pathHere: string[]) => {
    for (const a of args) {
      const sym = resolveSymbol(checker, a);
      const decl = sym?.valueDeclaration ?? sym?.declarations?.[0];
      if (decl && ts.isClassDeclaration(decl) && own(decl)) {
        const intercept = decl.members.find(
          (m) => ts.isMethodDeclaration(m) && m.name.getText() === 'intercept',
        );
        if (intercept) visit(intercept, pathHere);
      }
    }
  };

  const visitDecorators = (node: ts.Node, pathHere: string[]) => {
    if (!ts.canHaveDecorators(node)) return;
    for (const d of ts.getDecorators(node) ?? []) {
      const expr = d.expression;
      const callee = ts.isCallExpression(expr) ? expr.expression : expr;
      if (callee.getText() === 'UseInterceptors' && ts.isCallExpression(expr)) {
        visitInterceptors(expr.arguments, pathHere);
        continue;
      }
      const sym = resolveSymbol(checker, callee);
      const decl = sym?.valueDeclaration ?? sym?.declarations?.[0];
      const body = bodyOf(decl);
      if (body && own(body)) visit(body, pathHere);
    }
  };

  const classifyExternal = (
    call: ts.CallExpression,
    decl: ts.Declaration | undefined,
    name: string,
    pathHere: string[],
  ) => {
    const file = decl?.getSourceFile().fileName ?? '';
    const receiver = ts.isPropertyAccessExpression(call.expression)
      ? call.expression.expression
      : undefined;
    if (/[\\/](sequelize|sequelize-typescript)[\\/]/.test(file)) {
      if (name === 'query') {
        const text = sqlText(checker, call.arguments[0]);
        const effect = text === undefined ? undefined : classifySql(text);
        // SQL passed in as a parameter: not known here (the runtime guard sees it)
        if (!effect) hit('unresolved', pathHere, call, name, ['*']);
        else if (effect.write) hit('db', pathHere, call, name, effect.tables);
        return;
      }
      if (!SEQUELIZE_WRITES.has(name)) return;
      let table: string | undefined;
      if (receiver) {
        const type = checker.getTypeAtLocation(receiver);
        const sym = type.getSymbol() ?? type.aliasSymbol;
        table = tableOfClass(sym?.valueDeclaration ?? sym?.declarations?.[0]);
      }
      hit('db', pathHere, call, name, [table ?? '*']);
      return;
    }
    if (/[\\/]bull[\\/]/.test(file)) {
      if (/^(add|addBulk|pause|resume|empty|clean|obliterate|removeJobs|retryJobs|update|remove|moveTo\w*|discard|promote)$/.test(name)) {
        hit('queue', pathHere, call, name);
      }
      return;
    }
    if (/[\\/](ioredis|cache-manager[\w-]*)[\\/]/.test(file)) {
      const cacheManagerWrite = /^(set|mset|del|reset|wrap)$/.test(name);
      if (cacheManagerWrite || classifyRedis(name).write) {
        if (!/^(get|mget|keys|ttl|store|getClient)$/.test(name)) {
          hit('redis', pathHere, call, name);
        }
      }
      return;
    }
    if (/^(cookie|clearCookie)$/.test(name) && /express/.test(file)) {
      hit('cookie', pathHere, call, name);
    }
  };

  const visit = (fn: ts.Node, pathSoFar: string[]) => {
    if (seen.has(fn)) return;
    seen.add(fn);
    const pathHere = [...pathSoFar, nameOf(fn)];
    visitDecorators(fn, pathHere);

    const walk = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const name = ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : ts.isIdentifier(callee)
            ? callee.text
            : '';
        const sig = checker.getResolvedSignature(node);
        let decl: ts.Declaration | undefined = sig?.declaration as
          | ts.Declaration
          | undefined;
        if (!decl) {
          const sym = resolveSymbol(
            checker,
            ts.isPropertyAccessExpression(callee) ? callee.name : callee,
          );
          decl = sym?.valueDeclaration ?? sym?.declarations?.[0];
        }
        const body = bodyOf(decl);
        if (decl && own(decl)) {
          const target = body ? nameOf(body) : '';
          if (CACHE_POPULATION.has(target)) {
            // allowed: cache population
          } else if (body) {
            visit(body, pathHere);
          } else if (UNRESOLVED_WRITE.test(name)) {
            // an interface / abstract method: no body to follow
            hit(
              /^(cookie|clearCookie)$/.test(name) ? 'cookie' : 'unresolved',
              pathHere,
              node,
              name,
            );
          }
        } else if (decl) {
          classifyExternal(node, decl, name, pathHere);
        } else if (UNRESOLVED_WRITE.test(name)) {
          hit(
            /^(cookie|clearCookie)$/.test(name) ? 'cookie' : 'unresolved',
            pathHere,
            node,
            name,
          );
        }
      } else if (
        (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) &&
        !(ts.isCallExpression(node.parent) && node.parent.expression === node) &&
        !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) &&
        !ts.isDecorator(node.parent)
      ) {
        // a function passed by reference: `.then(this.x)`, `map(helper)`
        const sym = resolveSymbol(
          checker,
          ts.isPropertyAccessExpression(node) ? node.name : node,
        );
        const decl = sym?.valueDeclaration;
        const body = bodyOf(decl);
        if (
          body &&
          own(body) &&
          body !== fn &&
          (ts.isMethodDeclaration(body) || ts.isFunctionDeclaration(body) ||
            ((ts.isVariableDeclaration(body) || ts.isPropertyDeclaration(body)) && body.initializer)) &&
          !CACHE_POPULATION.has(nameOf(body))
        ) {
          visit(body, pathHere);
        }
      }
      ts.forEachChild(node, walk);
    };
    const target =
      ts.isVariableDeclaration(fn) || ts.isPropertyDeclaration(fn)
        ? fn.initializer
        : (fn as FnLike).body;
    if (target) walk(target);
  };

  // class-level interceptors apply to every handler of the class
  visitDecorators(cls, [className]);
  visit(start, []);
  return [...hits.values()].sort((a, b) =>
    formatHit(a).localeCompare(formatHit(b)),
  );
};
