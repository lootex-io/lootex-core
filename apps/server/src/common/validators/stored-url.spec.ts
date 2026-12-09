/**
 * Second review S14: every URL a user stores for others (collection images,
 * featured video, external links; account avatar) is https (media also ipfs).
 * Before: `featuredVideoUrl` and `externalLinks[].url` took any string, so a
 * collection owner could store `javascript:` links for every visitor.
 */
import 'reflect-metadata';
import { ArgumentMetadata, BadRequestException, ValidationPipe } from '@nestjs/common';
import { CollectionUpdateDTO } from '@/api/v3/collection/collection.dto';
import { UpdateAccountDTO } from '@/api/v3/account/account.dto';
import { isStoredUrl } from './stored-url';

const pipe = new ValidationPipe({ transform: true });
const validate = (metatype: any, body: Record<string, unknown>) =>
  pipe.transform(body, { type: 'body', metatype, data: '' } as ArgumentMetadata);

const HOSTILE = [
  'javascript:alert(document.cookie)',
  'JavaScript:alert(1)',
  ' javascript:alert(1)',
  'java\tscript:alert(1)',
  '\u0001javascript:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'vbscript:msgbox(1)',
  'http://example.com/x',
  // product decision 2026-12-08: https only (ipfs for media), no http, no mailto
  'HTTP://example.com/x',
  'http:example.com',
  'mailto:owner@example.com',
  'MAILTO:owner@example.com',
  'file:///etc/passwd',
  '//evil.example/x',
  'https://user:pass@evil.example/',
  `https://example.com/${'a'.repeat(3000)}`,
];

const collectionBody = (extra: Record<string, unknown>) => ({
  name: 'n',
  creatorFee: 0,
  ...extra,
});

describe('stored URLs (S14)', () => {
  it('isStoredUrl accepts https links and https/ipfs media only', () => {
    expect(isStoredUrl('https://x.com/lootex', 'link')).toBe(true);
    expect(isStoredUrl('ipfs://bafy/1.png', 'media')).toBe(true);
    expect(isStoredUrl('ipfs://bafy/1.png', 'link')).toBe(false);
    for (const url of HOSTILE) {
      expect({ url, link: isStoredUrl(url, 'link'), media: isStoredUrl(url, 'media') }).toEqual({
        url,
        link: false,
        media: false,
      });
    }
  });

  it.each(HOSTILE.map((url) => [url]))('collection update refuses hostile URL #%# in every URL field', async (url) => {
    for (const body of [
      collectionBody({ featuredVideoUrl: url }),
      collectionBody({ bannerImageUrl: url }),
      collectionBody({ logoImageUrl: url }),
      collectionBody({ featuredImageUrl: url }),
      collectionBody({ externalLinks: [{ name: 'Website', url }] }),
    ]) {
      await expect(validate(CollectionUpdateDTO, body)).rejects.toBeInstanceOf(BadRequestException);
    }
  });

  it('decision 2026-12-08: an external link is https only (no ipfs, http, mailto); media may be ipfs', async () => {
    for (const url of ['ipfs://bafy/x', 'http://example.com', 'mailto:a@example.com']) {
      await expect(
        validate(CollectionUpdateDTO, collectionBody({ externalLinks: [{ name: 'x', url }] })),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
    await expect(
      validate(CollectionUpdateDTO, collectionBody({ featuredVideoUrl: 'ipfs://bafy/v.mp4' })),
    ).resolves.toBeInstanceOf(CollectionUpdateDTO);
    await expect(
      validate(UpdateAccountDTO, { avatarUrl: 'ipfs://bafy/a.png' }),
    ).resolves.toBeInstanceOf(UpdateAccountDTO);
  });

  it('collection update refuses external links that are not {name,url,...} strings', async () => {
    for (const externalLinks of [
      [{ url: { toString: 'x' } }],
      ['https://x.com'],
      [{ url: 'https://x.com', iconName: { x: 1 } }],
      Array.from({ length: 21 }, () => ({ url: 'https://x.com' })),
    ]) {
      await expect(
        validate(CollectionUpdateDTO, collectionBody({ externalLinks })),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
  });

  it('account profile refuses a hostile avatar URL', async () => {
    for (const url of HOSTILE) {
      await expect(validate(UpdateAccountDTO, { avatarUrl: url })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    }
  });

  it('accepts what the edit forms send', async () => {
    await expect(
      validate(
        CollectionUpdateDTO,
        collectionBody({
          bannerImageUrl: 'https://cdn.example/b.png',
          logoImageUrl: 'ipfs://bafy/logo.png',
          featuredVideoUrl: 'https://cdn.example/v.mp4',
          externalLinks: [
            { name: 'Website', placeholder: 'https://', iconName: 'globe', url: 'https://example.com' },
            { name: 'Discord', url: '' },
          ],
        }),
      ),
    ).resolves.toBeInstanceOf(CollectionUpdateDTO);
    await expect(
      validate(CollectionUpdateDTO, collectionBody({ featuredVideoUrl: '' })),
    ).resolves.toBeInstanceOf(CollectionUpdateDTO);
    await expect(
      validate(UpdateAccountDTO, { avatarUrl: 'https://cdn.example/a.png', introduction: 'hi' }),
    ).resolves.toBeInstanceOf(UpdateAccountDTO);
  });
});
