// Fault-injecting JSON-RPC proxy between the server processes and anvil.
// e2e only: lets a scenario make one process see an RPC failure, or a stale
// answer, at a chosen point (see e2e/README.md, "Fault injection").
//
//   /api, /poller, /nft          JSON-RPC, forwarded to UPSTREAM; the path names the caller
//   POST   /__control/rules      {client?, method?, to?, dataIncludes?, paramsExclude?, action: 'fail'|'hold'|'answer'|'lag', times?, error?, result?, blocks?} -> {id}
//   GET    /__control/rules/:id  {hits, holding}
//   DELETE /__control/rules/:id  removes the rule, releases what it holds -> {hits}
//   DELETE /__control/rules      removes every rule
//   GET    /__control/counts     JSON-RPC calls forwarded or answered since the last reset, per
//                                caller and method: {api: {total, methods: {eth_call: 3, …}}, …}
//   DELETE /__control/counts     resets the counters -> the counts before the reset
//
// Every call is counted, also each call of a JSON-RPC batch and calls a rule
// answered or failed (they are work the caller asked for).
//
// 'fail' answers a JSON-RPC error without asking anvil (`error`: the
// {code, message, data?} to answer, default a node failure; e.g.
// {code: 3, message: 'execution reverted', data: '0x...'} is a revert). 'hold' asks anvil at
// once and keeps the answer back until the rule is removed, which is exactly a
// stale read. 'answer' answers each matching CALL (also inside a JSON-RPC
// batch) with `result` without asking anvil; the other calls of the request
// still go to anvil. With `paramsExclude` a call whose JSON params contain that
// text does not match (e.g. '"latest"'): together they play a node that is
// behind (no header, no logs for blocks it lacks). `times` limits a rule to its
// first N matching requests.
//
// 'lag' (review 7 Y3 / Y4) plays a load-balanced endpoint with two backends,
// one at the head and one `blocks` (default 1) behind it, answering the
// requests of the matching `client` alternately (per client: the 1st, 3rd, …
// request goes to the backend that is behind). The backend that is behind
// answers like a node that has not got the newest blocks: eth_blockNumber is
// head - blocks, "latest" means its own head, a call pinned to a block it
// lacks answers -32000 "header not found", a header / receipt / block of a
// newer block is null, and eth_getLogs returns no log above its head.
import http from 'node:http';

const UPSTREAM = process.env.UPSTREAM ?? 'http://anvil:8545';
const PORT = Number(process.env.PORT ?? 8545);

let nextId = 1;
/** @type {Map<string, {match: any, action: string, times: number, hits: number, release: Promise<void>, open: () => void, holding: number}>} */
const rules = new Map();

const readBody = (req) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

const send = (res, status, body) => {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(text);
};

const matches = (match, client, call) => {
  if (match.client && match.client !== client) return false;
  if (match.method && match.method !== call.method) return false;
  if (match.paramsExclude && JSON.stringify(call.params ?? []).includes(match.paramsExclude)) {
    return false;
  }
  const tx = call.params?.[0];
  if (match.to && `${tx?.to}`.toLowerCase() !== match.to.toLowerCase()) {
    return false;
  }
  if (
    match.dataIncludes &&
    !`${tx?.data ?? tx?.input ?? ''}`
      .toLowerCase()
      .includes(match.dataIncludes.toLowerCase().replace(/^0x/, ''))
  ) {
    return false;
  }
  return true;
};

const findRule = (client, calls) => {
  for (const rule of rules.values()) {
    if (rule.hits >= rule.times || rule.action === 'answer' || rule.action === 'lag') continue;
    if (calls.some((call) => matches(rule.match, client, call))) {
      rule.hits += 1;
      return rule;
    }
  }
  return undefined;
};

// ---- 'lag': the backend one (or `blocks`) behind ----
const upstreamCall = async (payload) => {
  const response = await fetch(UPSTREAM, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return response.json();
};
const hex = (n) => `0x${n.toString(16)}`;
const NO_HEADER = { code: -32000, message: 'header not found' };
// params index of the block tag of the state reads
const TAG_INDEX = { eth_call: 1, eth_getBalance: 1, eth_getCode: 1, eth_getTransactionCount: 1, eth_getStorageAt: 2 };
const blockOf = (value) => (value === null || value === undefined ? null : Number(BigInt(value)));

/** The 'lag' rule of `client`, if this request goes to the backend that is behind. */
const lagFor = (client) => {
  for (const rule of rules.values()) {
    if (rule.action !== 'lag' || rule.hits >= rule.times) continue;
    if (rule.match.client && rule.match.client !== client) continue;
    rule.turn ??= {};
    const turn = (rule.turn[client] = (rule.turn[client] ?? 0) + 1);
    rule.hits += 1;
    return turn % 2 === 1 ? rule : undefined;
  }
  return undefined;
};

/**
 * Answers `calls` as a node at (upstream head - blocks): each call is
 * answered here, or rewritten, forwarded and its answer trimmed.
 */
const answerBehind = async (rule, calls) => {
  const head = Number(BigInt((await upstreamCall({ jsonrpc: '2.0', id: 0, method: 'eth_blockNumber', params: [] })).result));
  const own = head - (rule.blocks ?? 1);
  const isLatest = (tag) => tag === undefined || tag === null || tag === 'latest' || tag === 'pending' || tag === 'safe' || tag === 'finalized';
  const plan = calls.map((call) => {
    const params = Array.isArray(call.params) ? [...call.params] : [];
    const result = (value) => ({ answer: { jsonrpc: '2.0', id: call.id, result: value } });
    const failure = (error) => ({ answer: { jsonrpc: '2.0', id: call.id, error } });
    switch (call.method) {
      case 'eth_blockNumber':
        return result(hex(own));
      case 'eth_getBlockByNumber': {
        if (isLatest(params[0])) params[0] = hex(own);
        else if (typeof params[0] === 'string' && params[0].startsWith('0x') && blockOf(params[0]) > own) return result(null);
        return { forward: { ...call, params } };
      }
      case 'eth_getLogs': {
        const filter = { ...(params[0] ?? {}) };
        if (filter.blockHash) return { forward: call, trimLogs: own };
        const from = isLatest(filter.fromBlock) ? own : blockOf(filter.fromBlock) ?? 0;
        let to = isLatest(filter.toBlock) ? own : blockOf(filter.toBlock);
        if (from > own) return result([]);
        if (to > own) to = own;
        filter.fromBlock = hex(from);
        filter.toBlock = hex(to);
        return { forward: { ...call, params: [filter, ...params.slice(1)] } };
      }
      case 'eth_getTransactionReceipt':
      case 'eth_getBlockByHash':
      case 'eth_getTransactionByHash':
        return { forward: call, hideAbove: own };
      default: {
        const index = TAG_INDEX[call.method];
        if (index === undefined) return { forward: call };
        const tag = params[index];
        if (isLatest(tag)) params[index] = hex(own);
        else if (typeof tag === 'string' && tag.startsWith('0x') && blockOf(tag) > own) return failure(NO_HEADER);
        else if (typeof tag === 'object' && tag?.blockNumber && blockOf(tag.blockNumber) > own) return failure(NO_HEADER);
        return { forward: { ...call, params } };
      }
    }
  });
  const forwards = plan.filter((p) => p.forward).map((p) => p.forward);
  const answers = forwards.length > 0 ? await upstreamCall(forwards) : [];
  const byId = new Map((Array.isArray(answers) ? answers : [answers]).map((a) => [JSON.stringify(a.id), a]));
  return plan.map((p) => {
    if (p.answer) return p.answer;
    const answer = byId.get(JSON.stringify(p.forward.id));
    if (p.hideAbove !== undefined && answer?.result) {
      const number = blockOf(answer.result.blockNumber ?? answer.result.number);
      if (number !== null && number > p.hideAbove) {
        if (p.forward.method === 'eth_getTransactionByHash') {
          return { ...answer, result: { ...answer.result, blockHash: null, blockNumber: null, transactionIndex: null } };
        }
        return { ...answer, result: null };
      }
    }
    if (p.trimLogs !== undefined && Array.isArray(answer?.result)) {
      return { ...answer, result: answer.result.filter((log) => blockOf(log.blockNumber) <= p.trimLogs) };
    }
    return answer;
  });
};

/** @type {Record<string, {total: number, methods: Record<string, number>}>} */
let counts = {};
const count = (client, calls) => {
  const entry = (counts[client] ??= { total: 0, methods: {} });
  for (const call of calls) {
    entry.total += 1;
    const method = `${call?.method}`;
    entry.methods[method] = (entry.methods[method] ?? 0) + 1;
  }
};

const control = async (req, res, path) => {
  if (path === '/__control/health') return send(res, 200, { ok: true });
  if (path === '/__control/counts') {
    if (req.method === 'GET') return send(res, 200, counts);
    if (req.method === 'DELETE') {
      const before = counts;
      counts = {};
      return send(res, 200, before);
    }
    return send(res, 405, { error: 'GET or DELETE' });
  }
  const id = path.split('/')[3];
  if (req.method === 'POST' && !id) {
    const { action, times, error, result, ...match } = JSON.parse(await readBody(req));
    if (action !== 'fail' && action !== 'hold' && action !== 'answer' && action !== 'lag') {
      return send(res, 400, { error: 'action must be fail, hold, answer or lag' });
    }
    const { blocks } = match;
    delete match.blocks;
    let open;
    const release = new Promise((resolve) => {
      open = resolve;
    });
    const rule = {
      match,
      action,
      error,
      result,
      blocks,
      times: times ?? Number.POSITIVE_INFINITY,
      hits: 0,
      holding: 0,
      release,
      open,
    };
    const ruleId = String(nextId++);
    rules.set(ruleId, rule);
    return send(res, 200, { id: ruleId });
  }
  if (req.method === 'GET' && id) {
    const rule = rules.get(id);
    if (!rule) return send(res, 404, { error: 'no such rule' });
    return send(res, 200, { hits: rule.hits, holding: rule.holding });
  }
  if (req.method === 'DELETE') {
    const removed = id ? [id] : [...rules.keys()];
    let hits = 0;
    for (const ruleId of removed) {
      const rule = rules.get(ruleId);
      if (!rule) continue;
      hits += rule.hits;
      rule.open();
      rules.delete(ruleId);
    }
    return send(res, 200, { hits });
  }
  return send(res, 404, { error: 'unknown control request' });
};

http
  .createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://proxy').pathname;
      if (path.startsWith('/__control')) return await control(req, res, path);

      const client = path.split('/')[1] || 'any';
      const body = await readBody(req);
      const parsed = JSON.parse(body);
      const calls = Array.isArray(parsed) ? parsed : [parsed];
      count(client, calls);
      const rule = findRule(client, calls);

      if (!rule) {
        const behind = lagFor(client);
        if (behind) {
          const merged = await answerBehind(behind, calls);
          return send(res, 200, Array.isArray(parsed) ? merged : merged[0]);
        }
      }

      if (rule?.action === 'fail') {
        const error = (call) => ({
          jsonrpc: '2.0',
          id: call.id,
          error: rule.error ?? { code: -32000, message: 'e2e: injected RPC failure' },
        });
        return send(
          res,
          200,
          Array.isArray(parsed) ? calls.map(error) : error(parsed),
        );
      }

      // 'answer' rules: per call, the rest goes upstream
      const answered = calls.map((call) => {
        for (const r of rules.values()) {
          if (r.action !== 'answer' || r.hits >= r.times) continue;
          if (matches(r.match, client, call)) {
            r.hits += 1;
            return { jsonrpc: '2.0', id: call.id, result: r.result ?? null };
          }
        }
        return undefined;
      });
      if (answered.some(Boolean)) {
        const rest = calls.filter((_, i) => !answered[i]);
        let restAnswers = [];
        if (rest.length > 0) {
          const upstream = await fetch(UPSTREAM, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(rest),
          });
          restAnswers = await upstream.json();
        }
        const byId = new Map(restAnswers.map((a) => [JSON.stringify(a.id), a]));
        const merged = calls.map((call, i) => answered[i] ?? byId.get(JSON.stringify(call.id)));
        return send(res, 200, Array.isArray(parsed) ? merged : merged[0]);
      }

      const upstream = await fetch(UPSTREAM, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      const answer = await upstream.text();
      if (rule?.action === 'hold') {
        rule.holding += 1;
        await rule.release;
      }
      return send(res, upstream.status, answer);
    } catch (error) {
      return send(res, 502, { error: `${error}` });
    }
  })
  .listen(PORT, '0.0.0.0', () => {
    console.log(`rpc-proxy on :${PORT} -> ${UPSTREAM}`);
  });
