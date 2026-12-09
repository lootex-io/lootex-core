import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';

/**
 * B10 (review 4, guard for U8 / U18): class checks over the source.
 *
 *  1. Every `confirmRanges({ ... })` (the second read of a poller, which
 *     finalises ranges and rewinds the checkpoint) passes `check:` - the
 *     run's `run.check()` - so a run that lost its job lock writes nothing
 *     (specs/JobLock.tla L5).
 *  2. In the poller services every checkpoint / range record write
 *     (`saveProgress(`, `.record(`, `.store(`, `.forgetRange(`) directly
 *     follows a `run?.check()` with no other `await` in between - or is the
 *     `rewind:` callback of a `confirmRanges` call (checked by confirmRanges
 *     itself).
 *  3. A `for (;;)` / `while (true)` loop in core/order-state that re-selects
 *     rows carries a skip set (`skipped`): a row that can not be written is
 *     never selected again in that loop (U8).
 */
const SRC = join(__dirname, '..', '..');

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : files(path);
    return /\.ts$/.test(name) && !/\.(spec|dbtest)\.ts$/.test(name) ? [path] : [];
  });

/** the text of the call starting at `start` (balanced parentheses) */
const callAt = (text: string, start: number) => {
  let depth = 0;
  for (let i = text.indexOf('(', start); i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return text.slice(start, i + 1);
  }
  return text.slice(start);
};

describe('B10: poller writes and order-state batch loops', () => {
  it('every confirmRanges call passes check (the run lock)', () => {
    const offenders: string[] = [];
    for (const file of files(SRC)) {
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(/\bconfirmRanges\(\{/g)) {
        if (!/\bcheck\s*:/.test(callAt(text, match.index))) {
          offenders.push(`${relative(SRC, file)}:${text.slice(0, match.index).split('\n').length}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('every checkpoint / range record write of a poller service is behind run.check()', () => {
    const pollers = [
      'microservice/event-poller/event-poller.service.ts',
      'microservice/event-poller-nft-transfer/event-poller-nft-transfer.service.ts',
    ];
    const offenders: string[] = [];
    for (const path of pollers) {
      const lines = readFileSync(join(SRC, path), 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (!/(this\.saveProgress\(|\)\.record\(|\.store\(|\.forgetRange\()/.test(line)) return;
        if (/^\s*(async\s+)?saveProgress\(/.test(line)) return; // the definition
        if (/rewind:\s*\(/.test(line)) return; // confirmRanges checks before rewind
        if (/saveRangeProgress|whitelist range/i.test(line)) return; // range sync: own checkpoint, see below
        // the nearest run?.check() before the write, with no other await in
        // between (the lock can be lost during any await)
        let j = i - 1;
        while (j >= Math.max(0, i - 8) && !/run\?\.check\(\)/.test(lines[j])) j--;
        const between = lines.slice(j + 1, i).join('\n');
        if (j < Math.max(0, i - 8) || /\bawait\b/.test(between)) {
          offenders.push(`${path}:${i + 1}: ${line.trim()}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  it('a re-selecting loop in core/order-state keeps a skip set', () => {
    const offenders: string[] = [];
    for (const file of files(join(SRC, 'core', 'order-state'))) {
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(/for \(;;\)|while \(true\)/g)) {
        const body = text.slice(match.index, match.index + 2500);
        if (!/\bskipped\b/.test(body)) {
          offenders.push(`${relative(SRC, file)}:${text.slice(0, match.index).split('\n').length}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
