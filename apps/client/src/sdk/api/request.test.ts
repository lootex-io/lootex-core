import { describe, expect, it } from 'vitest';

import { stringifyQuery } from './request';

describe('stringifyQuery', () => {
  it('should stringify query', () => {
    expect(stringifyQuery({ a: 1, b: [2, 3] })).toBe('a=1&b%5B0%5D=2&b%5B1%5D=3');
  });
});
