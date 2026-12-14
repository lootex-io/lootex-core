// Only retry a public image on the server's second IPFS gateway. Never
// forward a signed URL, a private gateway or a metadata endpoint.
export function ipfsFallback(src?: string) {
  const path = src?.match(
    /^https:\/\/ipfs\.io\/ipfs\/([a-zA-Z0-9]+(?:\/[\w.%-]+)*)$/,
  )?.[1];
  if (!path || path.split('/').some((part) => /^(?:\.|%2e){1,2}$/i.test(part)))
    return;
  return `https://gateway.pinata.cloud/ipfs/${path}`;
}
