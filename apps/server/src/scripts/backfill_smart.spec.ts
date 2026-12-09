// Review 5, V18: the backfill script must exit non-zero when it lost data --
// a "Critical Error" (the contract type could not be read, ...) or a batch it
// skipped -- so that an operator or a job runner sees it. It used to log the
// error and exit 0. The Nest application and the chain are stubbed; the
// script runs as it does from the command line (bootstrap at import).
const rpcService = {
  getContractInfo: jest.fn(),
  get: jest.fn(),
  ownerOf: jest.fn((id: string) => ({ method: 'ownerOf', param: [id] })),
};
const assetDao = { syncOwnershipFromChain: jest.fn() };
const app = {
  get: jest.fn((token: { name?: string }) =>
    token?.name === 'RpcService' ? rpcService : token?.name === 'AssetDao' ? assetDao : {},
  ),
  useLogger: jest.fn(),
  close: jest.fn(async () => undefined),
};

jest.mock('@nestjs/core', () => ({
  NestFactory: { createApplicationContext: jest.fn(async () => app) },
}));
jest.mock('../app.module', () => ({ AppModule: class AppModule {} }));
jest.mock('../core/dao/asset-dao', () => ({ AssetDao: class AssetDao {} }));
jest.mock('../core/third-party-api/rpc/rpc.service', () => ({ RpcService: class RpcService {} }));
jest.mock('../core/third-party-api/rpc/rpc-handler.service', () => ({
  RpcHandlerService: class RpcHandlerService {},
}));
jest.mock('../microservice/event-poller-nft-transfer/event-poller-nft-transfer.service', () => ({
  EventPollerNftTransferService: class EventPollerNftTransferService {},
  EventProject: {},
}));
jest.mock('../core/dao/event-poller.dao', () => ({ EventPollerDao: class EventPollerDao {} }));
jest.mock('../common/libs/libs.service', () => ({ RpcQueryChain: { SONEIUM: 'soneium' } }));
jest.mock('../core/third-party-api/rpc/interfaces', () => ({ RpcEnd: { default: 'default' } }));
jest.mock('../core/third-party-api/gateway/constants', () => ({
  ContractType: { UNKNOWN: 'UNKNOWN', ERC721: 'ERC721', ERC1155: 'ERC1155' },
}));
jest.mock('../microservice/event-poller-nft-transfer/constants', () => ({
  ERC_721_ABI: [],
  ERC_1155_ABI: [],
}));
jest.mock('@/core/log/process-logging', () => ({
  RedactingConsoleLogger: class RedactingConsoleLogger {},
  // review 6 (WB-handoff H1): the script's catch redacts the error text
  redactedErrorText: (error: unknown) => `${(error as Error)?.message ?? error}`,
}));
jest.mock('@/core/log/redaction-self-test', () => ({ enforceRedactionSelfTest: () => undefined }));
jest.mock('@/core/log/app-log', () => ({ AppLogger: class AppLogger {} }));

const runScript = async (args: string[]): Promise<number> => {
  const argv = process.argv;
  process.argv = ['node', 'backfill_smart.ts', ...args];
  const exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  try {
    jest.isolateModules(() => {
      require('./backfill_smart');
    });
    for (let i = 0; i < 200 && exit.mock.calls.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(exit).toHaveBeenCalled();
    return Number(exit.mock.calls[0][0]);
  } finally {
    exit.mockRestore();
    process.argv = argv;
  }
};

describe('backfill_smart exit status (review 5, V18)', () => {
  const CONTRACT = '0x0000000000000000000000000000000000000721';
  beforeEach(() => jest.clearAllMocks());

  it('a critical error exits non-zero', async () => {
    rpcService.getContractInfo.mockRejectedValue(new Error('rpc down'));
    expect(await runScript([CONTRACT])).not.toBe(0);
  });

  it('a skipped batch exits non-zero', async () => {
    rpcService.getContractInfo.mockResolvedValue([{ contractType: 'ERC721' }]);
    rpcService.get.mockRejectedValue(new Error('multicall failed'));
    expect(await runScript([CONTRACT, '1', '3'])).not.toBe(0);
  });

  it('a complete run exits 0', async () => {
    rpcService.getContractInfo.mockResolvedValue([{ contractType: 'ERC721' }]);
    rpcService.get.mockResolvedValue([
      { value: [1, 2, 3].map(() => ({ success: true, returnValues: ['0x' + '1'.repeat(40)] })) },
    ]);
    expect(await runScript([CONTRACT, '1', '3'])).toBe(0);
    expect(assetDao.syncOwnershipFromChain).toHaveBeenCalledTimes(3);
  });
});
