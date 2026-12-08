export const defaultDelivery = { point: { lat: 12.97, lon: 77.59 }, label: 'Bengaluru demo location' };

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
  let draft;
  let version = 0;
  let mapsRequest;
  let map;
  let marker;
  let geocoder;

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

  el('delivery-open').onclick = async () => {
    const current = getCurrent();
    const request = ++version;
    draft = undefined;
    el('pin-form').reset();
    el('address-search').reset();
    el('delivery-confirm').disabled = true;
    el('geolocate').disabled = false;
    el('map-load').disabled = false;
    el('maps-open').textContent = 'Open Google Maps';
    el('maps-open').href = 'https://www.google.com/maps/search/?api=1&query='
      + encodeURIComponent(current === defaultDelivery ? 'Bengaluru' : current.point.lat + ',' + current.point.lon);
    message();
    dialog.showModal();
    if (map) {
      map.setCenter(googlePoint(current.point));
      marker.position = googlePoint(current.point);
    }
    const { maps } = await configuration;
    if (request === version && dialog.open) el('map-load').hidden = !maps || Boolean(map);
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

  el('geolocate').onclick = () => {
    if (!navigator.geolocation) {
      message('Device location is unavailable. Choose a pin in Google Maps.');
      return;
    }
    const request = ++version;
    el('geolocate').disabled = true;
    message('Getting your location…');
    navigator.geolocation.getCurrentPosition(({ coords }) => {
      el('geolocate').disabled = false;
      if (request !== version || !dialog.open) return;
      const point = validPoint(coords.latitude, coords.longitude);
      if (point) {
        select(point, 'Current location',
          'Estimated accuracy: ' + Math.ceil(coords.accuracy) + ' m. Check the pin before saving.');
      }
    }, () => {
      el('geolocate').disabled = false;
      if (request === version && dialog.open) message('Could not get your location. Choose a pin in Google Maps instead.');
    }, { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 });
  };

  el('delivery-confirm').onclick = () => {
    if (!draft) return;
    onSelect(draft);
    dialog.close();
  };
}
