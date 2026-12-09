/**
 * Review 8 (the collection-controls browser failure, step "infinite scroll"):
 * a list read page by page with LIMIT / OFFSET repeats or skips rows unless
 * its order is TOTAL - Postgres orders tied rows arbitrarily, and differently
 * per LIMIT / OFFSET. As found `explore/assets` sorted by keys that tie (and a
 * keyword search by nothing) and `collections/:slug/all-assets` had no order.
 *
 * Mechanical half of the rule (the behavioural half is e2e 34, which pages
 * every public paginated GET): every Sequelize options object of this server
 * that has an `offset` also has an `order`, and every raw SQL template with
 * `offset :offset` has an `order by` (or is built by a function that appends
 * the explore tie-break). A uniqueness proof of the last key is the reader's
 * job; the e2e scenario catches the ties.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

declare const describe: any, it: any, expect: any;

const SRC = path.join(__dirname, '..', '..');

/** file#line -> why an offset without an order is fine there */
const EXEMPT: Record<string, string> = {
  'api/v3/explore/explore.service.ts#939':
    '_unionFindAssets pages SQL built by createSql with its sort (tieBrokenSql: ends with ae.asset_id); the template only appends limit / offset',
};

const files = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'scripts' || entry.name === 'test-support' ? [] : files(full);
    return /\.ts$/.test(entry.name) && !/\.(spec|dbtest)\.ts$/.test(entry.name) ? [full] : [];
  });

const findings = (): string[] => {
  const out: string[] = [];
  for (const file of files(SRC)) {
    const text = fs.readFileSync(file, 'utf8');
    if (!/offset/.test(text)) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const rel = path.relative(SRC, file);
    const visit = (node: ts.Node) => {
      if (ts.isObjectLiteralExpression(node)) {
        const names = node.properties
          .map((p) => (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : undefined))
          .filter(Boolean);
        const shorthand = node.properties.filter(ts.isShorthandPropertyAssignment).map((p) => p.name.text);
        const all = [...names, ...shorthand];
        // a Sequelize finder's options: where / include / attributes with offset
        // (not the `replacements` of a raw query: its SQL is checked below)
        const parent = node.parent;
        const isReplacements =
          (ts.isPropertyAssignment(parent) && /replacements$/i.test(parent.name.getText())) ||
          (ts.isVariableDeclaration(parent) && /replacements$/i.test(parent.name.getText()));
        if (!isReplacements && all.includes('offset') && all.some((n) => ['where', 'include', 'attributes', 'limit'].includes(n as string)) && !all.includes('order')) {
          const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          const key = `${rel}#${line}`;
          if (!EXEMPT[key]) out.push(`${key}: Sequelize options with offset and no order`);
        }
      }
      if (ts.isTemplateExpression(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        const raw = node.getText();
        if (/offset\s+:offset/i.test(raw) && !/order\s+by/i.test(raw) && !/(orderBy|order|sort)[A-Za-z]*Sql/.test(raw)) {
          const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          const key = `${rel}#${line}`;
          if (!EXEMPT[key]) out.push(`${key}: SQL with offset :offset and no order by`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return out;
};

describe('review 8: a paged read has an order', () => {
  it('every Sequelize offset has an order; every raw `offset :offset` an order by', () => {
    expect(findings()).toEqual([]);
  });

  it('every exemption is still needed', () => {
    const found = new Set(findings().map((f) => f.split(':')[0]));
    expect(Object.keys(EXEMPT).filter((k) => found.has(k))).toEqual([]);
  });
});
