import { INestApplication } from '@nestjs/common';
import { AddressInfo } from 'net';

/**
 * Review 11 U2 (test harness): an HTTP spec's app listens on 127.0.0.1 on a
 * port of its own, and the spec sends its requests to that address. As
 * found supertest bound the wildcard address on an ephemeral port (it calls
 * `listen(0)` on a server that is not listening) in a process where other
 * specs also open servers and Docker stacks run on the host. Returns the
 * base URL (`http://127.0.0.1:<port>`); `app.close()` closes it.
 */
export const listenLocal = async (app: INestApplication): Promise<string> => {
  await app.listen(0, '127.0.0.1');
  const { address, port } = app.getHttpServer().address() as AddressInfo;
  if (address !== '127.0.0.1') throw new Error(`the test app listens on ${address}, not 127.0.0.1`);
  return `http://127.0.0.1:${port}`;
};
