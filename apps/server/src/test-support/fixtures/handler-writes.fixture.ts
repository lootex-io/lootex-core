/**
 * Handlers the static GET write check (test-support/handler-writes.ts) must
 * see through; handler-writes.spec.ts. Not a controller, never compiled into
 * the server (tsconfig.build.json excludes src/test-support).
 */
import { Logger, UseInterceptors } from '@nestjs/common';
import { Op } from 'sequelize';
import { Collection } from '@/model/entities';
import { inBackground } from '@/common/utils/background';
import { Cacheable } from '@/common/decorator/cacheable.decorator';
import { CacheService } from '@/common/cache';
import { CacheOrQueue } from '@/core/bull-queue/cache/cache-or-queue.decorator';
import { QueueAsset } from '@/core/bull-queue/bull-queue.constant';

const logger = new Logger('fixture');

/** A free function that creates a row on a miss. */
const loadOrCreate = async (slug: string) => {
  const [row] = await Collection.findOrCreate({
    where: { slug },
    defaults: { slug },
  });
  return row;
};

class FixtureBase {
  /** inherited: the handler calls it as this.touch() */
  async touch(collection: Collection) {
    collection.set('name', 'x');
    await collection.save();
  }
}

export class FixtureDao extends FixtureBase {
  constructor(private readonly cacheService: CacheService) {
    super();
  }

  async findBySlug(slug: string) {
    // read, then a background write the old checker never saw
    const row = await Collection.findOne({ where: { slug } });
    inBackground(logger, 'warm', loadOrCreate(slug));
    return row;
  }

  /** write-capable by name; the old checker stopped here */
  async syncSomething(slug: string) {
    await this.cleanUp(slug);
  }

  private async cleanUp(slug: string) {
    await Collection.destroy({ where: { slug: { [Op.eq]: slug } } });
  }

  async cached(slug: string) {
    await this.cacheService.setCache(`fixture:${slug}`, 1, 5);
    return this.cacheService.getCache(`fixture:${slug}`);
  }
}

export class FixtureInterceptor {
  constructor(private readonly cacheService: CacheService) {}
  async intercept() {
    await this.cacheService.delCache('fixture');
  }
}

export class FixtureController {
  constructor(private readonly dao: FixtureDao) {}

  /** old checker: no hit (free function, findOrCreate, Model static call) */
  async readOnlyButCreates() {
    return this.dao.findBySlug('a');
  }

  /** old checker: one WRITE_CAPABLE hit, but not the destroy below it */
  async refreshThatDestroys() {
    return this.dao.syncSomething('a');
  }

  /** old checker: inherited method and .save() on a local instance unseen */
  async savesLocalInstance() {
    const row = await this.dao.findBySlug('a');
    await this.dao.touch(row);
  }

  /** cache population only: read-only for both checks */
  async onlyCaches() {
    return this.dao.cached('a');
  }

  @Cacheable({ key: 'fixture' })
  async decoratedRead() {
    return 1;
  }

  @CacheOrQueue(QueueAsset.name, QueueAsset.process.assetInfo)
  async decoratedQueue() {
    return 1;
  }

  @UseInterceptors(FixtureInterceptor)
  async intercepted() {
    return 1;
  }
}
