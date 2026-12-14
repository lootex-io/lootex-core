// Only public data. Read the preset itself, never the operator's local settings.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPublicClient, http, erc721Abi, parseAbi, getAddress } from 'viem';
import { mainnet } from 'viem/chains';

const preset = readFileSync(new URL('../docker-compose.ethereum.yml', import.meta.url), 'utf8');
const directory = readFileSync(new URL('../docs/ethereum.md', import.meta.url), 'utf8');
const [settings, rawDirectory] = preset.split('NFT_CURATED_PROJECTS: >-');
const projects = JSON.parse(rawDirectory.split('\n\n')[0]);
assert.equal(projects.length, 14);
assert.equal(new Set(projects.map(p => p.slug)).size, 14);
const entries = settings.split('NFT_POLLER_WHITELIST_ETH: >-')[1].trim().split(/,\s*/);
const addresses = new Set();
const samples = entries.map(entry => {
  const match = /^(0x[a-f0-9]{40}):(\d+):(\d+)(?:@(\d+)-(\d+))?$/.exec(entry);
  assert(match, 'Invalid Ethereum preset entry');
  const [, address, start, end, first, last] = match;
  assert(!addresses.has(address), 'Duplicate project');
  addresses.add(address);
  assert(BigInt(start) <= BigInt(end) && BigInt(end) <= 2147483647n);
  if (first) assert(BigInt(start) >= BigInt(first) && BigInt(end) <= BigInt(last));
  const project = projects.find(p => p.address === address);
  assert(project && project.sample >= Number(start) && project.sample <= Number(end));
  const row = directory.split('\n').find(line => line.includes(address));
  assert(row?.includes('https://opensea.io/collection/' + project.slug + ')'));
  assert.equal(row.split('|')[3].trim(), start + '–' + end);
  assert.equal(row.split('|')[4].trim(), String(project.sample));
  return { address: getAddress(address), token: BigInt(project.sample) };
});
assert.equal(samples.length, 14);
assert.equal(entries.filter(e => e.includes('@')).length, 2);
const artBlocks = '0xa7d8d9ef8d8ce8992df33d8b8cf4aebabd5bd270';
assert(entries.some(e => e.startsWith(artBlocks + ':') && e.endsWith('@78000000-78000998')));
const squiggle = '0x059edd72cd353df5106d2b9cc5ab83a52287ac3a';
assert(entries.includes(squiggle + ':0:9999@0-9999'));
console.log('14 unique projects, documented contracts and valid ranges');
if (process.argv.includes('--live')) {
  const client = createPublicClient({
    chain: mainnet,
    transport: http('https://ethereum-rpc.publicnode.com', { batch: true, timeout: 12000 }),
  });
  try {
    assert.equal(await client.getChainId(), mainnet.id);
    const blockNumber = await client.getBlockNumber();
    for (const { address, token } of samples) {
      const read = (functionName, args) => client.readContract({
        address, abi: [...erc721Abi, ...parseAbi(["function supportsInterface(bytes4) view returns (bool)"])], functionName, args, blockNumber,
      });
      const [name, standard, owner, uri] = await Promise.all([
        read('name', []), read('supportsInterface', ['0x80ac58cd']),
        read('ownerOf', [token]), read('tokenURI', [token]),
      ]);
      assert(standard && owner !== '0x' + '0'.repeat(40) && uri.length > 0);
      console.log(blockNumber.toString(), address, token.toString(), JSON.stringify(name).slice(0, 70));
    }
  } catch (error) {
    console.error(error.name, error.shortMessage?.slice(0, 130));
    console.error('Ethereum sample check failed. Check RPC availability and the next contract in the directory.');
    process.exitCode = 1;
  }
}

if (process.argv.includes('--local')) {
  const port = Number(process.env.API_HOST_PORT || '2999');
  assert(Number.isInteger(port) && port > 0 && port <= 65535, 'Invalid API_HOST_PORT');
  const read = async path => {
    const response = await fetch('http://127.0.0.1:' + port + '/api/v3/' + path, {
      redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    assert(response.ok, path + ' returned HTTP ' + response.status + '. Check startup progress and metadata availability.');
    return response.json();
  };
  let withImages = 0;
  for (const { address, token } of samples) {
    const contract = address.toLowerCase();
    const asset = await read('assets/eth/' + contract + '/' + token);
    assert.equal(asset.collectionChainShortName, 'eth');
    assert.equal(asset.contractAddress.toLowerCase(), contract);
    assert.equal(String(asset.assetTokenId), String(token));
    if (asset.assetImageUrl) withImages++;
  }
  for (const contract of [artBlocks, squiggle]) {
    const project = await read('collections/eth:' + contract);
    assert.equal(project.collectionOffersAllowed, false, 'Art Blocks must reject collection-wide offers');
  }
  const { tradingBoard } = await read('collections/trading-board?chainId=1&isAllCollection=true&timeRange=one_day&page=1&limit=20');
  assert.equal(tradingBoard.length, projects.length);
  let previous = Infinity;
  for (const row of tradingBoard) {
    assert(row.isVerified && addresses.has(row.contractAddress) && row.indexing);
    assert(row.indexing.scanned <= row.indexing.total);
    assert((row.openSeaVolume ?? -1) <= previous);
    previous = row.openSeaVolume ?? -1;
    console.log(row.name, row.openSeaVolume ?? 'unavailable', 'ETH ·', row.indexing.indexed, 'indexed ·',
      row.indexing.scanned, '/', row.indexing.total, 'IDs scanned');
  }
  console.log('14 Ethereum samples served, ' + withImages + ' with image URLs. Both shared contracts scoped.');
}
