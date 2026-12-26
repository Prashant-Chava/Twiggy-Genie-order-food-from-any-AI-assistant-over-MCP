import { describe, expect, it } from 'vitest';
import { isRestaurantOpen } from '../../src/domain/hours.js';

function istDate(isoWithOffset: string): () => Date {
  const d = new Date(isoWithOffset);
  return () => d;
}

describe('restaurant open_hours & is_open', () => {
  it('returns false when is_open is false regardless of time', () => {
    expect(isRestaurantOpen(false, '10:00-23:00', istDate('2026-12-26T14:00:00+05:30'))).toBe(false);
    expect(isRestaurantOpen(false, '18:00-02:00', istDate('2026-12-26T21:00:00+05:30'))).toBe(false);
  });

  it('handles daytime hours 10:00-23:00 in Asia/Kolkata', () => {
    expect(isRestaurantOpen(true, '10:00-23:00', istDate('2026-12-26T09:59:00+05:30'))).toBe(false);
    expect(isRestaurantOpen(true, '10:00-23:00', istDate('2026-12-26T10:00:00+05:30'))).toBe(true);
    expect(isRestaurantOpen(true, '10:00-23:00', istDate('2026-12-26T22:59:00+05:30'))).toBe(true);
    expect(isRestaurantOpen(true, '10:00-23:00', istDate('2026-12-26T23:00:00+05:30'))).toBe(false);
  });

  it('handles midnight-crossing hours 18:00-02:00 in Asia/Kolkata', () => {
    expect(isRestaurantOpen(true, '18:00-02:00', istDate('2026-12-26T17:59:00+05:30'))).toBe(false);
    expect(isRestaurantOpen(true, '18:00-02:00', istDate('2026-12-26T18:00:00+05:30'))).toBe(true);
    expect(isRestaurantOpen(true, '18:00-02:00', istDate('2026-12-26T23:45:00+05:30'))).toBe(true);
    expect(isRestaurantOpen(true, '18:00-02:00', istDate('2026-12-27T00:00:00+05:30'))).toBe(true);
    expect(isRestaurantOpen(true, '18:00-02:00', istDate('2026-12-27T01:59:00+05:30'))).toBe(true);
    expect(isRestaurantOpen(true, '18:00-02:00', istDate('2026-12-27T02:00:00+05:30'))).toBe(false);
    expect(isRestaurantOpen(true, '18:00-02:00', istDate('2026-12-27T03:00:00+05:30'))).toBe(false);
  });
});
