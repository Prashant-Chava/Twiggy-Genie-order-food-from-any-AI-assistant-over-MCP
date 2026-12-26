import { describe, expect, it } from 'vitest';
import { calculateEtaMinutes, haversineKm } from '../../src/domain/geo.js';

describe('geo & ETA maths', () => {
  it('computes 0 km for identical coordinates', () => {
    expect(haversineKm(12.9716, 77.5946, 12.9716, 77.5946)).toBeCloseTo(0, 6);
  });

  it('computes haversine distance accurately between Bengaluru points', () => {
    // ~5 km apart
    const d = haversineKm(12.9716, 77.5946, 12.9352, 77.6245);
    expect(d).toBeGreaterThan(4.5);
    expect(d).toBeLessThan(5.8);
  });

  it('calculates ETA = ceil(maxPrep + distanceKm / speedKmh * 60)', () => {
    // 20 min prep + 5 km at 20 km/h (15 min travel) = 35 min
    expect(calculateEtaMinutes(20, 5, 20)).toBe(35);
    // 15 min prep + 1 km at 20 km/h (3 min travel) = 18 min
    expect(calculateEtaMinutes(15, 1, 20)).toBe(18);
    // Configurable speed: 15 min prep + 10 km at 30 km/h (20 min) = 35 min
    expect(calculateEtaMinutes(15, 10, 30)).toBe(35);
  });
});
