/**
 * The static GET write check sees what the second-review version missed
 * (third review T3): free functions, findOrCreate / static model calls,
 * writes below a write-capable call, inherited methods, `.save()` on a local
 * instance, method decorators and interceptors. Fixtures:
 * test-support/fixtures/handler-writes.fixture.ts. RED: the old checker
 * (scratchpad baseline) returns nothing or stops early for each of them.
 */
import * as path from 'path';
import {
  NEVER_ON_GET,
  WriteHit,
  formatHit,
  loadProgram,
  writesReachable,
} from './handler-writes';

const SRC = path.resolve(__dirname, '..');

describe('static GET write check (T3)', () => {
  const analysis = loadProgram(SRC);
  const reach = (method: string) =>
    writesReachable(analysis, 'FixtureController', method);
  const show = (hits: WriteHit[]) => hits.map(formatHit);

  it('follows a free function started in the background to findOrCreate', () => {
    const hits = reach('readOnlyButCreates');
    expect(show(hits).join('\n')).toMatch(
      /FixtureController\.readOnlyButCreates > FixtureDao\.findBySlug > loadOrCreate -> Collection\.findOrCreate \[collections\]/,
    );
  });

  it('keeps going below a write-capable call', () => {
    const hits = reach('refreshThatDestroys');
    const destroy = hits.find((h) => h.name === 'destroy');
    expect(destroy).toMatchObject({ kind: 'db', tables: ['collections'] });
    expect(destroy.path).toEqual([
      'FixtureController.refreshThatDestroys',
      'FixtureDao.syncSomething',
      'FixtureDao.cleanUp',
    ]);
    expect(NEVER_ON_GET.test(destroy.name)).toBe(true);
  });

  it('follows inherited methods and .save() on a local instance', () => {
    const hits = reach('savesLocalInstance');
    expect(show(hits).join('\n')).toMatch(
      /FixtureBase\.touch -> collection\.save \[collections\]/,
    );
  });

  it('cache population is not a write', () => {
    expect(show(reach('onlyCaches'))).toEqual([]);
    // @Cacheable reads and populates the cache only
    expect(show(reach('decoratedRead'))).toEqual([]);
  });

  it('follows method decorators: @CacheOrQueue frees a finished job id and adds a queue job', () => {
    expect(reach('decoratedQueue')).toEqual([
      expect.objectContaining({ kind: 'queue', name: 'remove' }),
      expect.objectContaining({ kind: 'queue', name: 'add' }),
    ]);
  });

  it('follows @UseInterceptors', () => {
    expect(show(reach('intercepted')).join('\n')).toMatch(
      /FixtureInterceptor\.intercept > CacheService\.delCache -> this\.cacheManager\.del/,
    );
  });
});
