/**
 * Review 9, S2: a `user_wallets` row a migration quarantined
 * (`legacy_quarantined`, 202612080043: a later duplicate of another
 * account's address) confers no rights and no identity. As found,
 * `PUT orders/disable` and the JWT session check read every wallet row of an
 * account, quarantined ones included, so account B disabled account A's
 * orders through a row holding A's address in another spelling; two readers
 * filtered by hand.
 *
 * The one accessor is `model/entities/wallet.entity.ts`: the Wallet model's
 * default scope (`legacyQuarantined: false`; Sequelize applies it to finders,
 * counts, updates, destroys and to every `include` of Wallet) and
 * `ACTIVE_USER_WALLETS_SQL` for raw SQL. This guard fails when code outside
 * that module
 *   - calls `.unscoped()` / `.scope()` on the Wallet model,
 *   - writes `legacyQuarantined` into a wallet query (a second filter, or one
 *     that overrides the scope),
 *   - names `user_wallets` in a SQL string (instead of the helper),
 *   - includes Wallet without saying `required:` (the scope's `where` would
 *     silently turn an outer join into an inner one: a holder without a
 *     registered wallet would vanish from a list), or as a bare `Wallet`.
 * The behaviour is proved against Postgres in
 * api/v3/auth/wallet-quarantine.review9.dbtest.ts.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

declare const describe: any, it: any, expect: any;

const SRC = path.join(__dirname, '..', '..');
const ACCESSOR = path.join('model', 'entities', 'wallet.entity.ts');

const files = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return files(full);
    return /\.ts$/.test(entry.name) && !/\.(spec|dbtest)\.ts$/.test(entry.name) ? [full] : [];
  });

const WALLET_RECEIVER = /(^|\.)(Wallet|wallets?Repository)$/;

const hasModelWallet = (node: ts.ObjectLiteralExpression) =>
  node.properties.some(
    (p) => ts.isPropertyAssignment(p) && p.name.getText() === 'model' && p.initializer.getText() === 'Wallet',
  );

const propertyNames = (node: ts.ObjectLiteralExpression) =>
  node.properties.map((p) => (p.name ? p.name.getText() : undefined));

export const walletQuarantineFindings = (src = SRC): string[] => {
  const out: string[] = [];
  for (const file of files(src)) {
    const rel = path.relative(src, file);
    if (rel === ACCESSOR) continue;
    const text = fs.readFileSync(file, 'utf8');
    if (!/Wallet|wallet|user_wallets/i.test(text)) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const at = (node: ts.Node) => `${rel}#${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
    const visit = (node: ts.Node) => {
      // .unscoped() / .scope() on the Wallet model
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ['unscoped', 'scope'].includes(node.expression.name.text) &&
        WALLET_RECEIVER.test(node.expression.expression.getText())
      ) {
        out.push(`${at(node)}: .${node.expression.name.text}() on the Wallet model`);
      }
      // legacyQuarantined in a wallet query
      if (
        (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
        node.name.getText().replace(/['"]/g, '') === 'legacyQuarantined'
      ) {
        let walletQuery = false;
        for (let up: ts.Node | undefined = node.parent; up; up = up.parent) {
          if (ts.isObjectLiteralExpression(up) && hasModelWallet(up)) walletQuery = true;
          if (
            ts.isCallExpression(up) &&
            ts.isPropertyAccessExpression(up.expression) &&
            WALLET_RECEIVER.test(up.expression.expression.getText())
          ) {
            walletQuery = true;
          }
          if (ts.isFunctionLike(up)) break;
        }
        if (walletQuery) out.push(`${at(node)}: legacyQuarantined in a wallet query (the default scope decides it)`);
      }
      // raw SQL naming user_wallets
      if (
        (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) &&
        /\buser_wallets\b/i.test(node.getText())
      ) {
        out.push(`${at(node)}: SQL names user_wallets (use ACTIVE_USER_WALLETS_SQL)`);
      }
      // includes of Wallet
      if (ts.isObjectLiteralExpression(node) && hasModelWallet(node) && !propertyNames(node).includes('required')) {
        out.push(`${at(node)}: include of Wallet without required:`);
      }
      if (ts.isPropertyAssignment(node) && node.name.getText() === 'include') {
        const value = node.initializer;
        const bare = ts.isArrayLiteralExpression(value)
          ? value.elements.some((e) => ts.isIdentifier(e) && e.text === 'Wallet')
          : ts.isIdentifier(value) && value.text === 'Wallet';
        if (bare) out.push(`${at(node)}: bare include of Wallet (write { model: Wallet, required: ... })`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return out;
};

describe('review 9 S2: quarantined wallet rows are excluded through one accessor', () => {
  it('no wallet read outside wallet.entity.ts bypasses or re-implements the scope', () => {
    expect(walletQuarantineFindings()).toEqual([]);
  });

  it('the accessor exists: the default scope and the raw SQL helper', () => {
    const text = fs.readFileSync(path.join(SRC, ACCESSOR), 'utf8');
    expect(text).toMatch(/@DefaultScope\(\(\) => \(\{\s*where: \{ legacyQuarantined: false \}/);
    expect(text).toMatch(/export const ACTIVE_USER_WALLETS_SQL\s*=\s*\n?\s*'\(SELECT \* FROM user_wallets WHERE NOT legacy_quarantined\)'/);
  });

  it('bites: reports each kind of bypass', () => {
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'wq-'));
    fs.writeFileSync(
      path.join(dir, 'bad.ts'),
      [
        `Wallet.unscoped().findAll({});`,
        `this.walletRepository.scope('all').findOne({});`,
        `this.walletRepository.findAll({ where: { accountId, legacyQuarantined: false } });`,
        `Account.findAll({ include: { model: Wallet, where: { legacyQuarantined: true }, required: false } });`,
        'sequelize.query(`select 1 from user_wallets uw`);',
        `Account.findOne({ include: [{ model: Wallet }] });`,
        `Account.findByPk(id, { include: [Wallet] });`,
      ].join('\n'),
    );
    const found = walletQuarantineFindings(dir).map((f) => f.replace(/^bad\.ts#/, ''));
    fs.rmSync(dir, { recursive: true });
    expect(found).toEqual([
      '1: .unscoped() on the Wallet model',
      '2: .scope() on the Wallet model',
      '3: legacyQuarantined in a wallet query (the default scope decides it)',
      '4: legacyQuarantined in a wallet query (the default scope decides it)',
      '5: SQL names user_wallets (use ACTIVE_USER_WALLETS_SQL)',
      '6: include of Wallet without required:',
      '7: bare include of Wallet (write { model: Wallet, required: ... })',
    ]);
  });
});
