import { describe, expect, it } from 'vitest';
import { routeParam } from './route-param';

describe('routeParam (X3)', () => {
  it('decodes a percent-encoded route value once', () => {
    expect(routeParam('soneium%3A0xabc')).toBe('soneium:0xabc');
    expect(routeParam('soneium:0xabc')).toBe('soneium:0xabc');
    expect(routeParam('..%2Forders%2Fplatform-fee')).toBe('../orders/platform-fee');
    // double-encoded stays encoded once: the SDK pattern refuses the `%`
    expect(routeParam('%252e%252e')).toBe('%2e%2e');
  });

  it('an undecodable or missing value is none', () => {
    expect(routeParam('%E0%A4%A')).toBeUndefined();
    expect(routeParam(undefined)).toBeUndefined();
    expect(routeParam(['a', 'b'])).toBeUndefined();
  });
});
