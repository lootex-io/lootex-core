const { createRequire } = require('module');
const root = process.argv[2];
const req = createRequire(root + '/package.json');
const { ESLint } = req('eslint');
const entries = require(root + '/eslint/error-disclosure.cjs');
const bad = {
  'catch err.message': `try { f(); } catch (err) { throw new HttpException(err.message, 400); }`,
  'catch odd name .message': `try { f(); } catch (boom) { throw new BadRequestException(boom.message); }`,
  'catch template': 'try { f(); } catch (e) { throw new HttpException(`failed: ${e.message}`, 400); }',
  'catch template bare': 'try { f(); } catch (e) { throw new HttpException(`failed: ${e}`, 400); }',
  'catch object': `try { f(); } catch (e) { throw new HttpException(e, 500); }`,
  'catch response': `try { f(); } catch (error) { throw new HttpException(error.response, 500); }`,
  'catch obj arg': `try { f(); } catch (error) { throw new HttpException({ message: error.message }, 500); }`,
  'promise catch': `const p = () => g().catch((e) => { throw new HttpException(e.message, 400); });`,
  'outside catch': `function h(error) { throw new InternalServerErrorException(error.message); }`,
  'return {error: e}': `async function h() { try { await f(); } catch (e) { return { chainName: 1, error: e }; } }`,
  'return e.message': `async function h() { try { await f(); } catch (err) { return { ok: false, message: err.message }; } }`,
  'return e': `async function h() { try { await f(); } catch (err) { return err; } }`,
  'arrow catch obj': `const p = () => g().catch((e) => ({ error: e }));`,
  'push({error: e})': `async function h(r) { try { await f(); } catch (e) { r.push({ chainName: 1, error: e }); } }`,
  'res.json(e)': `function h(res) { try { f(); } catch (e) { res.json(e); } }`,
  'res.status().send(err.message)': `function h(res) { try { f(); } catch (err) { res.status(500).send(err.message); } }`,
  'res.json({error})': `function h(res, error) { res.status(500).json({ error: error }); }`,
};
const good = {
  'own message': `try { f(); } catch (err) { throw new HttpException('Order not found', 404); }`,
  'cause option': `try { f(); } catch (err) { throw new HttpException('upstream failed', 502, { cause: err }); }`,
  'rethrow': `try { f(); } catch (err) { log(err.message); throw err; }`,
  'dto message outside catch': `function h(dto) { throw new HttpException(dto.title, 400); }`,
  'return value': `async function h() { try { return await f(); } catch (e) { return { ok: false }; } }`,
  'push(value)': `async function h(r) { try { r.push({ v: await f() }); } catch (e) { r.push({ unavailable: true }); } }`,
  'res.json(data)': `function h(res, data) { res.json(data); }`,
};
(async () => {
  const eslint = new ESLint({ cwd: root, useEslintrc: false, overrideConfig: {
    parser: req.resolve('@typescript-eslint/parser'), parserOptions: { ecmaVersion: 2022, sourceType: 'module' },
    rules: { 'no-restricted-syntax': ['error', ...entries] } } });
  let fail = 0;
  for (const [kind, set, want] of [['bad', bad, true], ['good', good, false]]) for (const [name, code] of Object.entries(set)) {
    const [r] = await eslint.lintText(code, { filePath: root + '/src/__probe__.ts' });
    const hit = r.messages.some((m) => m.ruleId === 'no-restricted-syntax');
    const fatal = r.messages.find((m) => m.fatal);
    const ok = hit === want && !fatal;
    if (!ok) fail++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${kind} ${name}${fatal ? ' FATAL ' + fatal.message : ''}`);
  }
  console.log(fail ? `${fail} failed` : 'all cases ok');
  process.exit(fail ? 1 : 0);
})();
