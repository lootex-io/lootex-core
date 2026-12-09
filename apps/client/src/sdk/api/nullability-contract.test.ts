/**
 * Review 8, CLASS C(ii) / Z3: a field the server can return as null must be
 * nullable in the client's types, or the compiler cannot find the code that
 * dereferences it (review 7 made `seaportOrder` null for an unrepaired
 * legacy order; four SDK paths threw a TypeError on it while the client type
 * still said it was always there).
 *
 * ONE source: the server's response interfaces (below). This test reads them
 * with the TypeScript parser and the client's types with the TypeScript type
 * checker, and fails when a field the server declares `| null` is not
 * nullable on the client. Chosen over generating the client types from the
 * server's: the server's interfaces import Sequelize entities and Nest types
 * the client must not depend on, and the client's types carry client-only
 * fields (unitsToFill, ...).
 *
 * A new response interface the client reads goes in PAIRS. A server field
 * that can be null but is not declared so is the server's bug: declare it
 * `| null` there, and this test then asks the client to follow.
 */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const clientRoot = path.resolve(__dirname, '../../..');
const repoRoot = path.resolve(clientRoot, '../..');

type Pair = {
  /** server file (repo-relative) and interface name */
  server: [file: string, name: string];
  /** client file (client-root-relative) and exported type name */
  client: [file: string, name: string];
};

const PAIRS: Pair[] = [
  {
    server: ['apps/server/src/api/v3/order/order.interface.ts', 'OrderResponse'],
    client: ['src/sdk/order/types.ts', 'LootexOrder'],
  },
  {
    server: ['apps/server/src/api/v3/asset/asset.interface.ts', 'AssetResponse'],
    client: ['src/sdk/asset/types.ts', 'Asset'],
  },
  {
    server: ['apps/server/src/api/v3/collection/collection.interface.ts', 'CollectionInfo'],
    client: ['src/sdk/collection/types.ts', 'LootexCollection'],
  },
];

/** server interface -> { field: declared nullable } (syntactic: a `null` member of the declared union) */
const serverFields = (file: string, name: string): Map<string, boolean> => {
  const text = fs.readFileSync(path.join(repoRoot, file), 'utf8');
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found = source.statements.find(
    (s): s is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(s) && s.name.text === name,
  );
  if (!found) throw new Error(`${file}: no interface ${name}`);
  const isNull = (node: ts.TypeNode): boolean =>
    (ts.isLiteralTypeNode(node) && node.literal.kind === ts.SyntaxKind.NullKeyword) ||
    (ts.isUnionTypeNode(node) && node.types.some(isNull)) ||
    (ts.isParenthesizedTypeNode(node) && isNull(node.type));
  const fields = new Map<string, boolean>();
  for (const member of found.members) {
    if (!ts.isPropertySignature(member) || !member.type) continue;
    fields.set(member.name.getText(source), isNull(member.type));
  }
  return fields;
};

let program: ts.Program | undefined;
const clientProgram = () => {
  if (program) return program;
  const roots = [...new Set(PAIRS.map((p) => path.join(clientRoot, p.client[0])))];
  program = ts.createProgram(roots, {
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    baseUrl: clientRoot,
    paths: { '@/*': ['./src/*'] },
  });
  return program;
};

/** client type -> { field: nullable (or any / unknown) } */
const clientFields = (file: string, name: string): Map<string, boolean> => {
  const p = clientProgram();
  const checker = p.getTypeChecker();
  const source = p.getSourceFile(path.join(clientRoot, file));
  if (!source) throw new Error(`no client file ${file}`);
  const moduleSymbol = checker.getSymbolAtLocation(source);
  const symbol = moduleSymbol && checker.getExportsOfModule(moduleSymbol).find((s) => s.name === name);
  if (!symbol) throw new Error(`${file}: no exported ${name}`);
  const type = checker.getDeclaredTypeOfSymbol(symbol);
  const accepts = (t: ts.Type): boolean =>
    (t.flags & (ts.TypeFlags.Null | ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0 ||
    (t.isUnion() && t.types.some(accepts));
  const fields = new Map<string, boolean>();
  for (const prop of checker.getPropertiesOfType(type)) {
    const declaration = prop.valueDeclaration ?? prop.declarations?.[0];
    if (!declaration) continue;
    fields.set(prop.name, accepts(checker.getTypeOfSymbolAtLocation(prop, declaration)));
  }
  return fields;
};

/** the fields the server declares nullable that the client type does not accept null for */
const nullabilityMismatches = (pair: Pair): string[] => {
  const server = serverFields(...pair.server);
  const client = clientFields(...pair.client);
  return [...server.entries()]
    .filter(([field, nullable]) => nullable && client.has(field) && !client.get(field))
    .map(([field]) => `${pair.client[1]}.${field}: the server's ${pair.server[1]}.${field} can be null`);
};

describe('C(ii): fields the server returns as null are nullable in the client types', () => {
  it.each(PAIRS.map((p) => [`${p.server[1]} -> ${p.client[1]}`, p] as const))('%s', (_label, pair) => {
    // the pair is real: both sides exist and share fields
    const shared = [...serverFields(...pair.server).keys()].filter((f) => clientFields(...pair.client).has(f));
    expect(shared.length).toBeGreaterThan(0);
    expect(nullabilityMismatches(pair)).toEqual([]);
  });

  it('the check finds a mismatch (seaportOrder declared null on the server)', () => {
    expect(serverFields(...PAIRS[0].server).get('seaportOrder')).toBe(true);
    expect(clientFields(...PAIRS[0].client).get('seaportOrder')).toBe(true);
  });
});
