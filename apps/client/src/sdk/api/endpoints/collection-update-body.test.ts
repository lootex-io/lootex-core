import { describe, expect, it } from 'vitest';
import { COLLECTION_UPDATE_FIELDS, collectionUpdateBody } from './collection';

describe('W6 H2: PUT collections/:slug sends only the declared fields', () => {
  it('the whole GET answer spread in: only the DTO fields reach the body, no slug', () => {
    const body = collectionUpdateBody({
      id: 'x',
      slug: 's',
      chainId: 1868,
      floorPrice: '1',
      name: 'N',
      isCreatorFee: true,
      creatorFee: '5',
      creatorFeeAddress: '0x976EA74026E726554dB657fA54763abd0C3a0aa9',
      externalLinks: [{ name: 'web', url: 'https://x', iconName: 'i', placeholder: 'p', id: 7 }],
    } as unknown as Parameters<typeof collectionUpdateBody>[0]);
    expect(Object.keys(body).every((key) => (COLLECTION_UPDATE_FIELDS as readonly string[]).includes(key))).toBe(true);
    expect(body).not.toHaveProperty('slug');
    expect(body).toEqual({
      name: 'N',
      isCreatorFee: true,
      creatorFee: '5',
      creatorFeeAddress: '0x976EA74026E726554dB657fA54763abd0C3a0aa9',
      externalLinks: [{ name: 'web', url: 'https://x', iconName: 'i', placeholder: 'p' }],
    });
  });

  it('null is sent (a recipient cleared), undefined is not', () => {
    expect(
      collectionUpdateBody({ slug: 's', creatorFeeAddress: null, description: undefined }),
    ).toEqual({ creatorFeeAddress: null });
  });
});
