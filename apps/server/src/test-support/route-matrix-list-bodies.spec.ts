/**
 * Review 5, V14: the bulk routes (`POST orders/bulk`, `POST
 * orders/certification`) take a JSON list, validated by a ParseArrayPipe of
 * their own. The global RequestValidationPipe skips arrays, and the pipes
 * were built without `whitelist` / `forbidNonWhitelisted`, so an undeclared
 * field of a list item reached the handler while the same field in the body
 * of `POST orders` was a 400.
 *
 * For every ParseArrayPipe of every controller (found from Nest's route
 * metadata, so a new list route is checked without being named here): its
 * options are the global pipe's, and an undeclared field of an item is
 * refused by the pipe instance the route really runs.
 */
import * as path from 'path';
import { BadRequestException } from '@nestjs/common';
import { REQUEST_VALIDATION_OPTIONS } from '@/common/validators/request-validation.pipe';
import { listBodyPipes } from './route-matrix';

const SRC = path.resolve(__dirname, '..');

const messagesOf = async (run: () => Promise<unknown>): Promise<string[]> => {
  try {
    await run();
    return [];
  } catch (error) {
    if (!(error instanceof BadRequestException)) throw error;
    const message = (error.getResponse() as { message?: unknown }).message;
    return ([] as unknown[]).concat(message).map(String);
  }
};

describe('V14: JSON-list bodies refuse undeclared fields like every other body', () => {
  const pipes = listBodyPipes(SRC);

  it('finds the list routes', () => {
    expect(pipes.map((p) => p.handler).sort()).toEqual(
      expect.arrayContaining([
        'OrderController.createBulkSeaportOrder',
        'OrderController.getOrdersCertification',
      ]),
    );
  });

  it('every ParseArrayPipe has the options of the global validation pipe', () => {
    const wrong = pipes
      .filter(({ pipe }) =>
        Object.entries(REQUEST_VALIDATION_OPTIONS).some(
          ([key, value]) => pipe.options?.[key] !== value,
        ),
      )
      .map(({ handler, pipe }) => `${handler}: ${JSON.stringify(pipe.options ?? {})}`);
    expect(wrong).toEqual([]);
  });

  it('an undeclared field of a list item is a 400 naming it', async () => {
    for (const { handler, pipe } of pipes) {
      const messages = await messagesOf(() =>
        pipe.transform([{ undeclaredField: 'x' }], { type: 'body', data: undefined }),
      );
      expect({ handler, refused: messages.some((m) => m.includes('undeclaredField should not exist')) })
        .toEqual({ handler, refused: true });
    }
  });
});
