#!/usr/bin/env node
// Compares the effective environment of the production profile's services with
// scripts/prod-profile/expected-env.tsv (review 6, X13). See that file for the
// rules. Used by scripts/prod-profile-check.sh.
//
//   node check-env.mjs <expected-env.tsv> <.env.example> <source-label> < services.json
//
// services.json: { "<service>": { "<VAR>": "<value>", ... }, ... }
// Prints one `PASS env ...` / `FAIL env ...` line per service (and one per
// problem); never prints a value of a secret-same rule or of a variable whose
// name looks secret. Exit 0 only when every service matched and at least one
// service and one variable were checked (an empty input is a failure).
import { readFileSync } from 'node:fs';

const [tablePath, examplePath, label = 'environment'] = process.argv.slice(2);
if (!tablePath || !examplePath) {
  console.error('usage: check-env.mjs <expected-env.tsv> <.env.example> <label> < services.json');
  process.exit(2);
}

const GROUPS = { '@backend': ['backend-api', 'event-poller', 'event-poller-nft-transfer'] };
const SECRETISH = /SECRET|PASSWORD|TOKEN|API_KEY|PRIVATE|RPC_URL/;

const parseExample = (text) => {
  const out = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
};

const example = parseExample(readFileSync(examplePath, 'utf8'));
const expected = {}; // service -> var -> rule
const noneServices = new Set();
for (const [i, raw] of readFileSync(tablePath, 'utf8').split('\n').entries()) {
  if (!raw.trim() || raw.trimStart().startsWith('#')) continue;
  const [svcs, name, rule = ''] = raw.split('\t');
  if (!svcs || !name || (name !== '(none)' && rule === '')) {
    console.log(`FAIL env table line ${i + 1} is malformed`);
    process.exit(1);
  }
  for (const s of svcs.split(',').flatMap((x) => GROUPS[x.trim()] ?? [x.trim()])) {
    if (name === '(none)') { noneServices.add(s); continue; }
    expected[s] ??= {};
    if (expected[s][name] !== undefined) {
      console.log(`FAIL env table: ${s} ${name} listed twice (line ${i + 1})`);
      process.exit(1);
    }
    expected[s][name] = rule;
  }
}

let input;
try {
  input = JSON.parse(readFileSync(0, 'utf8'));
} catch (e) {
  console.log(`FAIL env (${label}): the services' environment could not be read (${e.message})`);
  process.exit(1);
}
const services = Object.keys(input ?? {});
if (services.length === 0) {
  console.log(`FAIL env (${label}): no service found -- nothing was checked`);
  process.exit(1);
}

const show = (name, v) => (SECRETISH.test(name) ? `<${String(v ?? '').length} characters>` : JSON.stringify(v));
const PLACEHOLDER = /change[-_]?me|replace[-_]?me|placeholder|^lootexpassword$|^secret$|^password$/i;

const judge = (name, rule, actual) => {
  if (rule.startsWith('=')) {
    const want = rule.slice(1);
    return actual === want ? null : `is ${show(name, actual)}, expected ${show(name, want)}`;
  }
  if (rule.startsWith('$')) {
    const ref = rule.slice(1);
    const want = process.env[ref];
    if (want === undefined) return `the check does not define ${ref} (table rule ${rule})`;
    return actual === want ? null : `is ${show(name, actual)}, expected the check's ${ref} ${show(name, want)}`;
  }
  if (rule.startsWith('secret-same:')) {
    const ref = rule.slice('secret-same:'.length);
    const want = process.env[ref];
    if (!want) return `the check generated no ${ref} to compare with`;
    if (!actual) return 'is empty (a secret is required)';
    if (PLACEHOLDER.test(actual)) return 'is a placeholder value';
    return actual === want ? null : `is not the secret ${ref} of this run (value not shown)`;
  }
  if (rule === 'example') {
    if (!(name in example)) return 'has rule `example` but apps/server/configs/.env.example does not set it';
    return actual === example[name] ? null : `is ${show(name, actual)}, expected .env.example's ${show(name, example[name])}`;
  }
  return `unknown rule "${rule}" in the table`;
};

let failed = 0;
let checkedVars = 0;
const allTableServices = new Set([...Object.keys(expected), ...noneServices]);
for (const svc of services.sort()) {
  const env = input[svc] ?? {};
  const problems = [];
  if (!allTableServices.has(svc)) {
    problems.push('the service is not in scripts/prod-profile/expected-env.tsv');
  } else if (noneServices.has(svc)) {
    for (const k of Object.keys(env)) problems.push(`${k} is set; the table says this service has no environment`);
  } else {
    const rules = expected[svc] ?? {};
    const star = rules['*'];
    for (const [k, v] of Object.entries(env)) {
      checkedVars += 1;
      const rule = rules[k] ?? star;
      if (rule === undefined) { problems.push(`${k} is not in the expected table (value ${show(k, v)})`); continue; }
      const p = judge(k, rule, v);
      if (p) problems.push(`${k} ${p}`);
    }
    for (const k of Object.keys(rules)) {
      if (k !== '*' && !(k in env)) problems.push(`${k} is missing (rule ${rules[k].startsWith('secret') ? 'secret' : rules[k]})`);
    }
  }
  if (problems.length === 0) {
    console.log(`PASS env (${label}) ${svc}: ${Object.keys(env).length} variables as in the expected table`);
  } else {
    failed += 1;
    console.log(`FAIL env (${label}) ${svc}: ${problems.length} difference(s) from the expected table`);
    for (const p of problems) console.log(`    ${svc}: ${p}`);
  }
}
for (const svc of allTableServices) {
  if (!services.includes(svc)) {
    failed += 1;
    console.log(`FAIL env (${label}) ${svc}: listed in the table but not a service of the profile`);
  }
}
if (checkedVars === 0) {
  console.log(`FAIL env (${label}): no variable was checked`);
  failed += 1;
}
process.exit(failed === 0 ? 0 : 1);
