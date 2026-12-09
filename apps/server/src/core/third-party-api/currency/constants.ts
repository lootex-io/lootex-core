// Chainlink USD price feeds on Ethereum mainnet, keyed by token symbol.
// Only the active chain's native token plus USDC/USDT are queried.
export const ChainlinkUsdFeedAddress: Record<string, string> = {
  ETH: '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419',
  BTC: '0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c',
  BNB: '0x14e613AC84a31f709eadbdF89C6CC390fDc9540A',
  AVAX: '0xFF3EEb22B5E3dE6e705b44749C2559d704923FD7',
  MATIC: '0x7bAC85A8a13A4BcD8abb3eB7d6b4d632c5a57676',
  USDT: '0x3E7d1eAB13ad0104d2750B8863b489D65364e32D',
  USDC: '0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6',
};

export const StablecoinSymbols = ['USDC', 'USDT'];

export const CacheExpiredSeconds = 31536000;

export const ChainlinkFeedAbi = [
  {
    inputs: [],
    name: 'decimals',
    outputs: [{ internalType: 'uint8', name: '', type: 'uint8' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [],
    name: 'latestRoundData',
    outputs: [
      { internalType: 'uint80', name: 'roundId', type: 'uint80' },
      { internalType: 'int256', name: 'answer', type: 'int256' },
      { internalType: 'uint256', name: 'startedAt', type: 'uint256' },
      { internalType: 'uint256', name: 'updatedAt', type: 'uint256' },
      { internalType: 'uint80', name: 'answeredInRound', type: 'uint80' },
    ],
    stateMutability: 'view',
    type: 'function',
  },
];

export const ChainlinkFeedCalls = [
  { reference: 'decimals', methodName: 'decimals', methodParameters: [] },
  {
    reference: 'latestRoundData',
    methodName: 'latestRoundData',
    methodParameters: [],
  },
];
