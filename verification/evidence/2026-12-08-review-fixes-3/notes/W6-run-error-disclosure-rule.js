const { createRequire } = require('module');
const root = process.argv[2]; // apps/server dir
const req = createRequire(root + '/package.json');
const { ESLint } = req('eslint');
const entries = require(process.argv[3]);
(async () => {
  const eslint = new ESLint({
    cwd: root,
    useEslintrc: false,
    overrideConfig: {
      parser: req.resolve('@typescript-eslint/parser'),
      parserOptions: { ecmaVersion: 2022, sourceType: 'module' },
      rules: { 'no-restricted-syntax': ['error', ...entries] },
    },
  });
  const results = await eslint.lintFiles(process.argv.slice(4));
  const seen = new Set();
  for (const r of results) for (const m of r.messages) {
    if (m.ruleId !== "no-restricted-syntax" && !m.fatal) continue; if (m.fatal) { console.log('FATAL', r.filePath, m.message); continue; }
    const key = `${r.filePath.replace(root + '/', '')}:${m.line}`;
    if (seen.has(key)) continue; seen.add(key);
    console.log(key);
  }
  console.error(`${seen.size} distinct lines`);
})();
