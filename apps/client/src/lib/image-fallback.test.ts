import { expect, it } from 'vitest';
import { ipfsFallback } from './image-fallback';

it('retries only a public IPFS image, once, with the same content path', () => {
  const path = 'QmNf1UsmdGaMbpatQ6toXSkzDpizaGmC9zfunCyoz1enD5/penguin/1.png';
  const fallback = ipfsFallback(`https://ipfs.io/ipfs/${path}`);
  expect(fallback).toBe(`https://gateway.pinata.cloud/ipfs/${path}`);
  expect(ipfsFallback(fallback)).toBeUndefined();
});

it('never forwards credentials, query strings or unrelated hosts', () => {
  for (const url of [
    'https://ipfs.io/ipfs/cid?key=example',
    'https://other.io/ipfs/cid',
    'https://ipfs.io.evil.test/ipfs/cid',
    'https://ipfs.io/ipfs/cid/../other',
    'https://user@ipfs.io/ipfs/cid',
    'https://ipfs.io/ipfs/',
    undefined,
  ])
    expect(ipfsFallback(url)).toBeUndefined();
});
