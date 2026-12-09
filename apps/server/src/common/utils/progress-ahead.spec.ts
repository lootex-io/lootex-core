import { PROGRESS_AHEAD_REPEAT_MS, reportProgressAhead } from './progress-ahead';

declare const describe: any, it: any, expect: any, jest: any;

/** Review 7 Y6: a saved poller progress above the head is said loudly, at the first round and then every few minutes. */
describe('reportProgressAhead', () => {
  it('logs at error level at once, then once per PROGRESS_AHEAD_REPEAT_MS, and resets when the head passes', () => {
    const logger = { error: jest.fn() };
    const t0 = 1_000_000;
    expect(reportProgressAhead(logger, 'Seaport poller', 1, 150, 100, t0)).toBe(true);
    expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/saved progress \(block 150\) is ABOVE the chain head \(block 100\)/));
    expect(reportProgressAhead(logger, 'Seaport poller', 1, 150, 100, t0 + PROGRESS_AHEAD_REPEAT_MS - 1)).toBe(false);
    expect(reportProgressAhead(logger, 'Seaport poller', 1, 150, 100, t0 + PROGRESS_AHEAD_REPEAT_MS)).toBe(true);
    // the head passes the progress: nothing, and the next time it is ahead is logged at once
    expect(reportProgressAhead(logger, 'Seaport poller', 1, 150, 150, t0 + PROGRESS_AHEAD_REPEAT_MS + 1)).toBe(false);
    expect(reportProgressAhead(logger, 'Seaport poller', 1, 160, 150, t0 + PROGRESS_AHEAD_REPEAT_MS + 2)).toBe(true);
    expect(logger.error).toHaveBeenCalledTimes(3);
  });

  it('a progress at or below the head says nothing', () => {
    const logger = { error: jest.fn() };
    expect(reportProgressAhead(logger, 'NFT poller x', 1, 100, 100)).toBe(false);
    expect(reportProgressAhead(logger, 'NFT poller x', 1, 90, 100)).toBe(false);
    expect(logger.error).not.toHaveBeenCalled();
  });
});
