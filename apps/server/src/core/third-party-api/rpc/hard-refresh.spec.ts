import { RpcService } from './rpc.service';
import { ContractType } from '../gateway/constants';
import { env } from '@/configuration/env';

declare const describe: any, it: any, expect: any, jest: any, afterEach: any;

describe('curated NFT metadata is explicitly requested', () => {
  afterEach(() => jest.restoreAllMocks());
  const address = '0x' + '1'.repeat(40);
  const owner = '0x' + '2'.repeat(40);
  const uri = 'https://example.invalid/token/42';
  const setup = () => {
    jest.spyOn(env, 'curatedProjects').mockReturnValue('configured');
    return Object.assign(Object.create(RpcService.prototype), {
      logService: { log: jest.fn() }, _logRpc: jest.fn(),
      _getContractInfos: async () => new Map([[address, { contractType: ContractType.ERC721 }]]),
      TokenUri: jest.fn(), ownerOf: jest.fn(),
      get: async () => [{ value: [
        { methodParameters: ['42'], returnValues: [uri], success: true },
        { returnValues: [owner], success: true },
      ] }],
      normalize: data => ({ tokenUri: data.tokenUri, owner: data.ownerAddress, metadata: null }),
      getMetadata: jest.fn(), fetchMetadata: jest.fn(),
      loadMetadata: jest.fn().mockResolvedValue({ name: 'Updated' }),
    });
  };

  it('ordinary reads and batches keep the URI without fetching metadata', async () => {
    const svc = setup();
    expect(await svc.getNftByTokenIdByContract('demo', address, '42'))
      .toMatchObject({ tokenUri: uri, owner, metadata: null });
    await svc.getReturnData([{ tokenUri: uri, ownerAddress: owner }]);
    expect(svc.fetchMetadata).not.toHaveBeenCalled();
    expect(svc.getMetadata).not.toHaveBeenCalled();
    expect(svc.loadMetadata).not.toHaveBeenCalled();
  });

  it('one hard refresh follows the on-chain URI once and bypasses the cache', async () => {
    const svc = setup();
    const result = await svc.getNftByTokenIdByContract('demo', address, '42', true);
    expect(svc.loadMetadata).toHaveBeenCalledTimes(1);
    expect(svc.loadMetadata).toHaveBeenCalledWith(uri);
    expect(svc.getMetadata).not.toHaveBeenCalled();
    expect(result.metadata).toEqual({ name: 'Updated' });
  });
});
