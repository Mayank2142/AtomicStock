import { describe, expect, it } from 'vitest';
import { fixture } from '../harness/fixtures.js';

describe('assessment fixture', () => {
  it('reproduces the stock, dimensions, and checksum for the same seed', () => {
    const data = fixture(101);
    expect(fixture(101)).toEqual(data);
    expect(fixture(102).checksum).not.toBe(data.checksum);
    expect(data.nodes).toHaveLength(205);
    expect(data.skus).toHaveLength(50);
    expect(data.stock.reduce((sum, row) => sum + row.initial, 0)).toBe(1_200);
    expect(data.stock.some((row) => row.initial < row.safety_stock)).toBe(true);
  });
});
