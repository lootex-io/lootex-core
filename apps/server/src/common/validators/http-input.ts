import * as express from 'express';
import { parseQueryString } from './query-string';

/**
 * The Express instance the API runs on (main.ts), with the query parser of
 * query-string.ts (fourth review U12). Express reads `query parser` once,
 * when its router is created, so it is set here, before Nest or anybody
 * registers middleware. http-input.http.spec.ts boots a Nest app on it.
 */
export const createHttpServer = (): express.Express => {
  const server = express();
  server.set('query parser', parseQueryString);
  return server;
};
