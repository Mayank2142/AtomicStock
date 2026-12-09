import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultDelivery, readMapsPin, setupDelivery } from '../frontend/delivery.js';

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

describe('location request on first visit', () => {
  afterEach(() => vi.unstubAllGlobals());

  function page(current = defaultDelivery, promptState = null) {
    const elements = new Map();
    const el = (id) => {
      if (!elements.has(id)) elements.set(id, { hidden: true, addEventListener() {} });
      return elements.get(id);
    };
    const getCurrentPosition = vi.fn();
    const setItem = vi.fn();
    vi.stubGlobal('navigator', { geolocation: { getCurrentPosition } });
    vi.stubGlobal('sessionStorage', { getItem: () => promptState, setItem });
    const onSelect = vi.fn(() => true);
    const start = setupDelivery(el, Promise.resolve({}), () => current, onSelect);
    return { el, start, getCurrentPosition, onSelect, setItem };
  }

  it('asks immediately and saves an accepted position', async () => {
    const { el, start, getCurrentPosition, onSelect } = page();
    start();
    expect(el('location-prompt').hidden).toBe(false);
    expect(getCurrentPosition).toHaveBeenCalledTimes(1);
    const [accept] = getCurrentPosition.mock.calls[0];
    accept({ coords: { latitude: 13.034512, longitude: 77.618826, accuracy: 35 } });
    await vi.waitFor(() => expect(onSelect).toHaveBeenCalledWith({
      point: { lat: 13.034512, lon: 77.618826 }, label: 'Current location',
    }));
    expect(el('location-prompt').hidden).toBe(true);
  });

  it('keeps map selection available after a denial and skips repeat native prompts', async () => {
    const firstVisit = page();
    firstVisit.start();
    const [, deny] = firstVisit.getCurrentPosition.mock.calls[0];
    deny({ code: 1 });
    await vi.waitFor(() => expect(firstVisit.el('location-prompt-status').textContent).toContain('choose a delivery pin'));
    expect(firstVisit.el('location-prompt-status').textContent).toContain('Location permission is blocked');
    expect(firstVisit.getCurrentPosition).toHaveBeenCalledTimes(1);
    expect(firstVisit.onSelect).not.toHaveBeenCalled();
    expect(firstVisit.setItem).toHaveBeenCalledWith('atomicstock-location-prompt', 'asked');
    const reload = page(defaultDelivery, 'asked');
    reload.start();
    expect(reload.el('location-prompt').hidden).toBe(false);
    expect(reload.getCurrentPosition).not.toHaveBeenCalled();
  });

  it('retries a position lookup with high accuracy after a timeout', async () => {
    const { el, start, getCurrentPosition, onSelect } = page();
    start();
    expect(getCurrentPosition.mock.calls[0][2]).toMatchObject({ enableHighAccuracy: false, maximumAge: 60000 });
    getCurrentPosition.mock.calls[0][1]({ code: 3 });
    await vi.waitFor(() => expect(getCurrentPosition).toHaveBeenCalledTimes(2));
    const [accept, , options] = getCurrentPosition.mock.calls[1];
    expect(options).toMatchObject({ enableHighAccuracy: true, maximumAge: 0 });
    accept({ coords: { latitude: 13, longitude: 77, accuracy: 10 } });
    await vi.waitFor(() => expect(onSelect).toHaveBeenCalledTimes(1));
    expect(el('location-prompt').hidden).toBe(true);
  });

  it('explains when an embedded browser blocks device location', async () => {
    vi.stubGlobal('document', { featurePolicy: { allowsFeature: () => false } });
    const { el, start, getCurrentPosition } = page();
    start();
    await vi.waitFor(() => expect(el('location-prompt-status').textContent).toContain('This browser window blocks'));
    expect(getCurrentPosition).not.toHaveBeenCalled();
  });

  it('ignores late results after dismissal and respects a saved map pin', async () => {
    const firstVisit = page();
    firstVisit.start();
    const [accept] = firstVisit.getCurrentPosition.mock.calls[0];
    firstVisit.el('location-dismiss').onclick();
    accept({ coords: { latitude: 13, longitude: 77, accuracy: 10 } });
    await vi.waitFor(() => expect(firstVisit.el('startup-geolocate').disabled).toBe(false));
    expect(firstVisit.onSelect).not.toHaveBeenCalled();
    const saved = page({ point: { lat: 13, lon: 77 }, label: 'Google Maps pin' });
    saved.start();
    expect(saved.el('location-prompt').hidden).toBe(true);
    expect(saved.getCurrentPosition).not.toHaveBeenCalled();
  });
});
