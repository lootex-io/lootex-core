import { describe, expect, it, vi } from 'vitest';
import { isSyncUnconfirmed, syncUntilApplied } from './sync-until-applied';

const unconfirmed = (confirmations: number) => ({
  status: 'unconfirmed' as const,
  confirmations,
  required: 5,
});
const noSleep = async () => {};

describe('syncUntilApplied (EVENT_POLLER_CONFIRMATIONS = 5, product owner 2026-12-08)', () => {
  it('reports each "unconfirmed" answer and returns what the server applied', async () => {
    const sync = vi
      .fn()
      .mockResolvedValueOnce(unconfirmed(1))
      .mockResolvedValueOnce(unconfirmed(3))
      .mockResolvedValueOnce(['[ERC721:transfer] tokenId: 7']);
    const progress: number[] = [];
    const outcome = await syncUntilApplied({
      sync,
      onProgress: (p) => progress.push(p.confirmations),
      sleep: noSleep,
    });
    expect(progress).toEqual([1, 3]);
    expect(outcome).toEqual({
      applied: true,
      result: ['[ERC721:transfer] tokenId: 7'],
    });
  });

  it('gives up after maxAttempts without throwing: the pollers apply it later', async () => {
    const sync = vi.fn().mockResolvedValue(unconfirmed(0));
    const outcome = await syncUntilApplied({
      sync,
      maxAttempts: 3,
      sleep: noSleep,
    });
    expect(sync).toHaveBeenCalledTimes(3);
    expect(outcome).toEqual({ applied: false, last: unconfirmed(0) });
  });

  it('retries a failed call; the last failure is thrown', async () => {
    const sync = vi
      .fn()
      .mockRejectedValueOnce(new Error('busy'))
      .mockResolvedValueOnce([]);
    expect(await syncUntilApplied({ sync, sleep: noSleep })).toEqual({
      applied: true,
      result: [],
    });
    const failing = vi.fn().mockRejectedValue(new Error('down'));
    await expect(
      syncUntilApplied({ sync: failing, maxAttempts: 2, sleep: noSleep }),
    ).rejects.toThrow('down');
  });

  it('only the exact unconfirmed shape counts as pending', () => {
    expect(isSyncUnconfirmed(unconfirmed(2))).toBe(true);
    expect(isSyncUnconfirmed([])).toBe(false);
    expect(isSyncUnconfirmed(true)).toBe(false);
    expect(isSyncUnconfirmed(null)).toBe(false);
  });
});
