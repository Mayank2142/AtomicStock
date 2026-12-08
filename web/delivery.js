export const defaultDelivery = { point: { lat: 12.97, lon: 77.59 }, label: 'Bengaluru demo location' };
const promptKey = 'atomicstock-location-prompt';
const locationHelp = {
  denied: 'Location permission is blocked. Allow Location in your browser’s site settings, then retry, or choose a delivery pin.',
  unavailable: 'Your browser could not determine your position. Check that device location services are on, then retry, or choose a delivery pin.',
  timeout: 'Finding your location timed out. Retry in Chrome or Edge with location enabled, or choose a delivery pin.',
  blocked: 'This browser window blocks location access. Open the storefront in a regular browser or choose a delivery pin.',
  insecure: 'Automatic location requires HTTPS or localhost. Choose a delivery pin here.',
  unsupported: 'Device location is unavailable in this browser. Choose a delivery pin.',
};

function validPoint(lat, lon) {
  return Number.isFinite(lat) && Math.abs(lat) <= 90 && Number.isFinite(lon) && Math.abs(lon) <= 180
    ? { lat: Number(lat.toFixed(6)), lon: Number(lon.toFixed(6)) }
    : null;
}

function coordinatePair(text) {
  const pair = /^\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)\s*$/.exec(text);
  return pair ? validPoint(Number(pair[1]), Number(pair[2])) : null;
}

export function readMapsPin(text) {
  const point = coordinatePair(text);
  if (point) return point;
  try {
    const url = new URL(text);
    const google = /^(?:www\.|maps\.)?google\.(?:com|co\.in)$/.test(url.hostname);
    if (url.protocol !== 'https:' || !google) return null;
    const query = url.searchParams.get('query') ?? url.searchParams.get('q') ?? '';
    const pin = /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/.exec(url.pathname);
    return coordinatePair(query) ?? (pin ? validPoint(Number(pin[1]), Number(pin[2])) : null);
  } catch {
    return null;
  }
}

function googlePoint(point) {
  return { lat: point.lat, lng: point.lon };
}

function readDevicePosition(geolocation, options) {
  return new Promise((resolve) => {
    geolocation.getCurrentPosition(({ coords }) => {
      const point = validPoint(coords.latitude, coords.longitude);
      resolve(point ? { point, accuracy: Math.ceil(coords.accuracy) } : { reason: 'unavailable' });
    }, ({ code }) => {
      resolve({ reason: code === 1 ? 'denied' : code === 3 ? 'timeout' : 'unavailable' });
    }, options);
  });
}

async function deviceLocation() {
  if (globalThis.isSecureContext === false) return { reason: 'insecure' };
  const policy = globalThis.document?.permissionsPolicy ?? globalThis.document?.featurePolicy;
  if (policy?.allowsFeature?.('geolocation') === false) return { reason: 'blocked' };
  const { geolocation } = navigator;
  if (!geolocation) return { reason: 'unsupported' };

  const position = await readDevicePosition(geolocation, { enableHighAccuracy: false, timeout: 8000, maximumAge: 60000 });
  if (position.reason !== 'unavailable' && position.reason !== 'timeout') return position;
  return readDevicePosition(geolocation, { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 });
}

function loadGoogleMaps(key) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    const timeout = setTimeout(fail, 12000);
    function fail() {
      clearTimeout(timeout);
      reject(Error('Google Maps could not load.'));
    }
    window.gm_authFailure = fail;
    window.atomicStockMapsReady = () => {
      clearTimeout(timeout);
      resolve(window.google.maps);
    };
    script.async = true;
    const query = new URLSearchParams({
      key, callback: 'atomicStockMapsReady', loading: 'async', v: 'quarterly', region: 'IN',
    });
    script.src = 'https://maps.googleapis.com/maps/api/js?' + query;
    script.onerror = fail;
    document.head.append(script);
  });
}

export function setupDelivery(el, configuration, getCurrent, onSelect) {
  const dialog = el('delivery-dialog');
  const prompt = el('location-prompt');
  const startupButton = el('startup-geolocate');
  const startupStatus = el('location-prompt-status');
  let draft;
  let version = 0;
  let startupVersion = 0;
  let locationRequest;
  let promptState;
  let mapsRequest;
  let map;
  let marker;
  let geocoder;

  try { promptState = sessionStorage.getItem(promptKey); } catch { /* Session storage can be unavailable. */ }

  function rememberPrompt(state) {
    promptState = state;
    try { sessionStorage.setItem(promptKey, state); } catch { /* Keep the in-page state. */ }
  }

  function getLocation() {
    locationRequest ??= deviceLocation().catch(() => ({ reason: 'unavailable' }))
      .finally(() => { locationRequest = undefined; });
    return locationRequest;
  }

  function hidePrompt() {
    startupVersion++;
    prompt.hidden = true;
  }

  async function askForLocation() {
    const request = ++startupVersion;
    rememberPrompt('asked');
    startupButton.disabled = true;
    startupStatus.textContent = 'Allow location access in your browser to set your delivery pin.';
    const result = await getLocation();
    startupButton.disabled = false;
    if (request !== startupVersion) return;
    if (result.reason) {
      startupStatus.textContent = locationHelp[result.reason];
      startupButton.textContent = 'Retry location';
      return;
    }
    if (onSelect({ point: result.point, label: 'Current location' })) hidePrompt();
    else startupStatus.textContent = 'Finish your current reservation or checkout before changing the delivery location.';
  }

  function message(text = '') {
    el('location-result').hidden = !text;
    el('location-result').textContent = text;
  }

  function select(point, label, description, center = true) {
    draft = { point, label };
    el('delivery-confirm').disabled = false;
    el('maps-open').href = 'https://www.google.com/maps/search/?api=1&query='
      + encodeURIComponent(point.lat + ',' + point.lon);
    el('maps-open').textContent = 'Check pin in Google Maps';
    if (marker) marker.position = googlePoint(point);
    if (map && center) {
      map.panTo(googlePoint(point));
      map.setZoom(17);
    }
    message(description);
  }

  function selectOnMap(position) {
    version++;
    const point = validPoint(position.lat(), position.lng());
    if (point) select(point, 'Google Maps pin', 'Map pin selected. Check it before saving.', false);
  }

  async function openPicker() {
    const current = getCurrent();
    const request = ++version;
    startupVersion++;
    startupStatus.textContent = 'Choose a delivery pin, or share your current location.';
    draft = undefined;
    el('pin-form').reset();
    el('address-search').reset();
    el('delivery-confirm').disabled = true;
    el('geolocate').disabled = false;
    el('geolocate').textContent = 'Use my current location';
    el('map-load').disabled = false;
    el('maps-open').textContent = 'Open Google Maps';
    el('maps-open').href = 'https://www.google.com/maps/search/?api=1&query='
      + encodeURIComponent(current.label === defaultDelivery.label ? 'Bengaluru' : current.point.lat + ',' + current.point.lon);
    message();
    dialog.showModal();
    if (map) {
      map.setCenter(googlePoint(current.point));
      marker.position = googlePoint(current.point);
    }
    const { maps } = await configuration;
    if (request === version && dialog.open) el('map-load').hidden = !maps || Boolean(map);
  }

  el('delivery-open').onclick = openPicker;
  el('startup-pick-location').onclick = openPicker;
  startupButton.onclick = askForLocation;
  el('location-dismiss').onclick = () => {
    rememberPrompt('dismissed');
    hidePrompt();
  };

  dialog.addEventListener('close', () => { version++; });

  el('map-load').onclick = async () => {
    const request = ++version;
    el('map-load').disabled = true;
    message('Loading Google Maps…');
    const { maps } = await configuration;
    if (!maps) return;
    try {
      mapsRequest ??= loadGoogleMaps(maps.key);
      const googleMaps = await mapsRequest;
      const [{ Map }, { AdvancedMarkerElement }, { Geocoder }] = await Promise.all([
        googleMaps.importLibrary('maps'), googleMaps.importLibrary('marker'), googleMaps.importLibrary('geocoding'),
      ]);
      if (request !== version || !dialog.open) return;
      el('map-tools').hidden = false;
      const point = googlePoint((draft ?? getCurrent()).point);
      map = new Map(el('delivery-map'), {
        center: point, zoom: 14, mapId: maps.mapId, streetViewControl: false, mapTypeControl: false,
        fullscreenControl: false, gestureHandling: 'cooperative',
      });
      marker = new AdvancedMarkerElement({ map, position: point, gmpDraggable: true, title: 'Delivery pin' });
      geocoder = new Geocoder();
      map.addListener('click', ({ latLng }) => { if (latLng) selectOnMap(latLng); });
      marker.addListener('dragend', ({ latLng }) => { if (latLng) selectOnMap(latLng); });
      el('map-load').hidden = true;
      message(draft ? 'Check the pin on the map before saving.' : 'Search for an address, or select a point on the map.');
    } catch {
      if (request !== version || !dialog.open) return;
      el('map-tools').hidden = true;
      message('Google Maps is unavailable here. Open Google Maps in a new tab and paste the pin, or use your current location.');
    } finally {
      el('map-load').disabled = false;
    }
  };

  el('address-search').onsubmit = async (event) => {
    event.preventDefault();
    const request = ++version;
    const address = el('delivery-address').value.trim();
    if (!address || !geocoder) return;
    message('Finding your address…');
    try {
      const { results: [result] } = await geocoder.geocode({ address, region: 'IN' });
      if (request !== version || !dialog.open) return;
      const location = result.geometry.location;
      const point = validPoint(location.lat(), location.lng());
      if (!point) throw Error();
      select(point, 'Google Maps pin', (result.partial_match ? 'Approximate match. ' : '')
        + result.formatted_address + ' · Check the pin before saving.');
    } catch {
      if (request === version && dialog.open) message('Could not find that address. Add a street or PIN code, or select a point on the map.');
    }
  };

  el('pin-form').onsubmit = (event) => {
    event.preventDefault();
    version++;
    const point = readMapsPin(el('pin-input').value.trim());
    if (!point) {
      draft = undefined;
      el('delivery-confirm').disabled = true;
      message('Copy the exact pin coordinates from Google Maps and paste them here. Short share links do not include coordinates.');
      return;
    }
    select(point, 'Google Maps pin', 'Pin found at ' + point.lat + ', ' + point.lon + '. Check the pin before saving.');
  };

  el('geolocate').onclick = async () => {
    const request = ++version;
    el('geolocate').disabled = true;
    message('Getting your location…');
    const result = await getLocation();
    el('geolocate').disabled = false;
    if (request !== version || !dialog.open) return;
    if (result.reason) {
      message(locationHelp[result.reason]);
      el('geolocate').textContent = 'Retry location';
      return;
    }
    select(result.point, 'Current location', 'Estimated accuracy: ' + result.accuracy + ' m. Check the pin before saving.');
  };

  el('delivery-confirm').onclick = () => {
    if (!draft) return;
    if (!onSelect(draft)) {
      message('Finish your current reservation or checkout before changing the delivery location.');
      return;
    }
    hidePrompt();
    dialog.close();
  };

  return function startLocationPrompt() {
    if (getCurrent().label !== defaultDelivery.label || promptState === 'dismissed') return;
    prompt.hidden = false;
    if (promptState !== 'asked') void askForLocation();
  };
}
