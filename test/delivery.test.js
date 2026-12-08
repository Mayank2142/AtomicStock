import { describe, expect, it } from 'vitest';
import { readMapsPin } from '../web/delivery.js';

describe('Google Maps delivery pin', () => {
  it('reads exact coordinates, search URLs and place pins', () => {
    const point = { lat: 12.91456, lon: 77.62012 };
    expect(readMapsPin('12.91456, 77.62012')).toEqual(point);
    expect(readMapsPin('https://www.google.com/maps/search/?api=1&query=12.91456%2C77.62012')).toEqual(point);
    expect(readMapsPin('https://www.google.com/maps/place/Bengaluru/@12.9,77.6,12z/data=!3d12.91456!4d77.62012'))
      .toEqual(point);
  });

  it('rejects ambiguous links, unrelated hosts and invalid positions', () => {
    expect(readMapsPin('https://www.google.com/maps/@12.9,77.6,12z')).toBeNull();
    expect(readMapsPin('https://maps.app.goo.gl/pin')).toBeNull();
    expect(readMapsPin('https://example.test/?query=12.9,77.6')).toBeNull();
    expect(readMapsPin('91,77.6')).toBeNull();
  });
});
