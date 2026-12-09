/**
 * Review 4 (W8 handoff H4): `GET explore/assets/test` queued its cache
 * refresh under the `assets` job name, so the consumer recomputed the
 * `/assets` answer and stored it under the `/test` cache key. Its own job
 * name, handled by ExploreConsumer.assetsTest.
 */
export const EXPLORE_ASSETS_TEST_JOB = 'assetsTest';
