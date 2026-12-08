const el = (id) => document.getElementById(id);
const currency = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const money = (cents) => currency.format(cents / 100);
const styles = [
  { name: 'Canvas Chore Jacket', category: 'outerwear', color: 'Oat', photo: 'chore', description: 'A relaxed utility layer with a clean collar and roomy patch pockets.' },
  { name: 'Heavyweight Crew Tee', category: 'essentials', color: 'Ivory', photo: 'tee', description: 'A structured crew neck with an easy fit and a clean finish.' },
  { name: 'Pleated Straight Trouser', category: 'bottoms', color: 'Espresso', photo: 'trouser', description: 'A straight-leg trouser with a front pleat and a full-length drape.' },
  { name: 'Court Low Sneaker', category: 'footwear', color: 'Dark Brown', photo: 'court', description: 'A low-profile court sneaker with a gum sole and understated stitching.' },
];
const orderStatuses = {
  PAYMENT_PENDING: ['Processing payment', 'We’re waiting for the payment provider.'],
  PAYMENT_UNKNOWN: ['Checking payment', 'Your stock is held while we verify the payment.'],
  VOID_PENDING: ['Resolving payment', 'The payment provider is processing a cancellation.'],
  PAYMENT_DECLINED: ['Payment declined', 'Your reservation was released.'],
  FAILED_VOIDED: ['Order cancelled', 'Payment was cancelled and your reservation was released.'],
  CONFIRMED: ['Order confirmed', 'Your order has been allocated for shipment.'],
};
const errors = {
  OUT_OF_STOCK: 'Stock changed while you were shopping. Review the available quantities and try again.',
  INVENTORY_BUSY: 'Stock is busy right now. Try again in a moment.',
  RESERVATION_EXPIRED: 'Your hold expired. You can try to reserve the bag again.',
  RESERVATION_UNAVAILABLE: 'This hold is no longer available. Review your bag before trying again.',
  INVALID_CART: 'Review the quantities and delivery coordinates in your bag.',
};
const storeKey = 'atomicstock-shop';
const legacyKey = 'atomicstock-pending';
const cart = new Map();
const pageSize = 8;
const tiltMotion = matchMedia('(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)');
let items = [];
let loadState = 'loading';
let category = 'all';
let limit = pageSize;
let hold;
let pending;
let lastOrder;
let busy = false;
let tracking = 0;
let trackingId;
let previewId;
let toastTimer;

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function icon(name) {
  const namespace = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(namespace, 'svg');
  const use = document.createElementNS(namespace, 'use');
  svg.classList.add('icon');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}

function iconButton(name, label, className) {
  const button = node('button', '', className);
  button.type = 'button';
  button.setAttribute('aria-label', label);
  button.append(icon(name));
  return button;
}

async function api(path, options) {
  const res = await fetch(path, { ...options, cache: 'no-store', signal: AbortSignal.timeout(12000) });
  const data = await res.json();
  return { res, data };
}

function styleFor(skuId, index = 0) {
  const number = Number(skuId.match(/\d+$/)?.[0]);
  const position = number > 0 ? number - 1 : index;
  return styles[position % styles.length];
}

function photo(item, eager = false) {
  const img = node('img');
  img.src = '/assets/' + item.photo + '.webp';
  img.alt = item.name + ' in ' + item.color;
  img.decoding = 'async';
  img.loading = eager ? 'eager' : 'lazy';
  return img;
}

function attachTilt(target) {
  const strength = Number(target.dataset.strength || 7);
  target.addEventListener('pointermove', (event) => {
    if (!tiltMotion.matches || event.pointerType !== 'mouse') return;
    const bounds = target.getBoundingClientRect();
    const horizontal = (event.clientX - bounds.left) / bounds.width;
    const vertical = (event.clientY - bounds.top) / bounds.height;
    target.style.setProperty('--rx', ((1 - vertical * 2) * strength).toFixed(2) + 'deg');
    target.style.setProperty('--ry', ((horizontal * 2 - 1) * strength).toFixed(2) + 'deg');
    target.style.setProperty('--light-x', (horizontal * 100).toFixed(1) + '%');
    target.style.setProperty('--light-y', (vertical * 100).toFixed(1) + '%');
    target.classList.add('is-tilting');
  });
  for (const event of ['pointerleave', 'pointercancel']) {
    target.addEventListener(event, () => {
      target.classList.remove('is-tilting');
      target.style.removeProperty('--rx');
      target.style.removeProperty('--ry');
    });
  }
}

function save() {
  try {
    sessionStorage.setItem(storeKey, JSON.stringify({
      cart: [...cart], hold, pending, lastOrder, lat: el('lat').value, lon: el('lon').value,
    }));
    sessionStorage.removeItem(legacyKey);
  } catch {
    // The active page can still retry with its in-memory key if storage is disabled.
  }
}

function restore() {
  try {
    const state = JSON.parse(sessionStorage.getItem(storeKey) ?? sessionStorage.getItem(legacyKey));
    if (!state) return;
    for (const [id, line] of state.cart) cart.set(id, { ...styleFor(id), ...line });
    hold = state.hold;
    pending = state.pending;
    lastOrder = state.lastOrder;
    if (typeof state.lat === 'string') el('lat').value = state.lat;
    if (typeof state.lon === 'string') el('lon').value = state.lon;
    if (pending) showStatus('An earlier request is unresolved. Retry it from your bag to recover its result.');
  } catch {
    // Storage can be unavailable or contain an earlier invalid session.
  }
}

function showStatus(message = '') {
  el('status').hidden = !message;
  el('status').textContent = message;
}

function notifyAdded(item) {
  const toast = el('toast');
  toast.textContent = item.name + ' added to your bag';
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 2600);
  const counter = el('bag-count');
  counter.classList.remove('bump');
  requestAnimationFrame(() => counter.classList.add('bump'));
}

const itemCount = () => [...cart.values()].reduce((sum, line) => sum + line.qty, 0);
const locked = () => busy || Boolean(hold || pending);

function canAdd(item, count = itemCount()) {
  return !locked() && item && (cart.get(item.skuId)?.qty ?? 0) < Math.min(item.sellable, 500) && count < 2000;
}

function changeQuantity(item, delta) {
  if (locked() || (delta > 0 && !canAdd(item))) return false;
  const qty = (cart.get(item.skuId)?.qty ?? 0) + delta;
  if (qty > 0) cart.set(item.skuId, { ...item, qty });
  else cart.delete(item.skuId);
  showStatus();
  save();
  renderBag();
  return true;
}

function openDialog(id) {
  const dialog = el(id);
  for (const other of document.querySelectorAll('dialog[open]')) {
    if (other !== dialog) other.close();
  }
  if (!dialog.open) dialog.showModal();
}

function productCard(item) {
  const card = node('article', '', 'product-card');
  const art = node('div', '', 'product-art');
  const cover = node('button', '', 'product-image-button');
  cover.type = 'button';
  cover.setAttribute('aria-label', 'View ' + item.name + ', ' + item.skuId);
  cover.append(photo(item));
  cover.onclick = () => openProduct(item);
  art.append(cover);
  if (item.sellable <= 5) art.append(node('span', item.sellable ? 'Low stock' : 'Sold out', 'product-chip'));
  const add = iconButton('i-plus', 'Add ' + item.name + ' to bag', 'quick-add');
  add.dataset.add = item.skuId;
  add.onclick = () => { if (changeQuantity(item, 1)) notifyAdded(item); };
  art.append(add);
  const meta = node('div', '', 'product-meta');
  const copy = node('div');
  const title = node('button', item.name, 'product-name');
  title.type = 'button';
  title.onclick = () => openProduct(item);
  copy.append(title, node('p', item.color + ' · ' + item.skuId, 'product-subtitle'));
  meta.append(copy, node('span', money(item.unitPrice), 'product-price'));
  card.append(art, meta);
  attachTilt(card);
  return card;
}

function renderCatalog() {
  const query = el('search').value.trim().toLowerCase();
  const matching = items.filter((item) =>
    (category === 'all' || item.category === category)
    && (item.name + ' ' + item.color + ' ' + item.skuId).toLowerCase().includes(query));
  if (el('sort').value === 'low') matching.sort((a, b) => a.unitPrice - b.unitPrice);
  if (el('sort').value === 'high') matching.sort((a, b) => b.unitPrice - a.unitPrice);
  const visible = matching.slice(0, limit);
  const grid = el('catalog');
  grid.setAttribute('aria-busy', String(loadState === 'loading'));
  grid.replaceChildren(...visible.map(productCard));
  if (!visible.length) {
    const message = loadState === 'loading' ? 'Loading live inventory…' :
      loadState === 'failed' ? 'Live inventory is unavailable. Refresh the page to try again.' :
      items.length ? 'No products match your search.' : 'The catalog is empty.';
    grid.append(node('p', message, 'catalog-message'));
  }
  el('more').hidden = visible.length >= matching.length;
  el('product-count').textContent = matching.length ? 'Showing ' + visible.length + ' of ' + matching.length + ' products' : '';
  updateAddButtons();
}

function updateAddButtons() {
  const count = itemCount();
  for (const button of document.querySelectorAll('[data-add]')) {
    button.disabled = !canAdd(items.find((item) => item.skuId === button.dataset.add), count);
  }
  const preview = el('preview-add');
  if (preview) {
    const item = items.find((product) => product.skuId === previewId);
    preview.disabled = !canAdd(item, count);
    preview.textContent = locked() ? 'Review your current bag' : item?.sellable ? 'Add to bag' : 'Sold out';
  }
}

function openProduct(item) {
  previewId = item.skuId;
  const detail = el('product-detail');
  const photoFrame = node('div', '', 'preview-photo');
  photoFrame.append(photo(item, true));
  const copy = node('div', '', 'preview-copy');
  const name = node('h2', item.name);
  name.id = 'product-title';
  const add = node('button', 'Add to bag', 'button button-primary');
  add.id = 'preview-add';
  add.type = 'button';
  add.onclick = () => {
    if (changeQuantity(item, 1)) {
      notifyAdded(item);
      openDialog('bag-dialog');
    }
  };
  copy.append(node('p', item.color + ' · ' + item.skuId, 'eyebrow'), name,
    node('strong', money(item.unitPrice)), node('p', item.description),
    node('p', item.sellable + ' available in live inventory'), add);
  detail.replaceChildren(photoFrame, copy);
  updateAddButtons();
  openDialog('product-dialog');
}

function renderBag() {
  const count = itemCount();
  el('bag-count').textContent = count;
  el('bag-open').setAttribute('aria-label', 'Shopping bag, ' + count + (count === 1 ? ' item' : ' items'));
  const restoreFocus = document.activeElement?.dataset.quantity;
  const lines = [...cart.values()].map((line) => {
    const item = items.find((product) => product.skuId === line.skuId) ?? line;
    const row = node('div', '', 'cart-line');
    const copy = node('div');
    const stepper = node('div', '', 'stepper');
    const minus = iconButton('i-minus', 'Remove one ' + line.name);
    const plus = iconButton('i-plus', 'Add one ' + line.name);
    minus.dataset.quantity = line.skuId + '-minus';
    plus.dataset.quantity = line.skuId + '-plus';
    minus.disabled = locked();
    plus.disabled = !canAdd(item, count);
    minus.onclick = () => changeQuantity(item, -1);
    plus.onclick = () => changeQuantity(item, 1);
    stepper.append(minus, node('span', String(line.qty)), plus);
    copy.append(node('h3', line.name), node('p', line.color + ' · ' + line.skuId), stepper);
    row.append(photo(line), copy, node('strong', money(line.unitPrice * line.qty)));
    return row;
  });
  if (!lines.length) {
    const empty = node('div', '', 'empty-bag');
    const shop = node('a', 'Explore the collection', 'button button-outline');
    shop.href = '#collection';
    shop.onclick = () => el('bag-dialog').close();
    empty.append(icon('i-bag'), node('p', 'Your bag is empty.'), shop);
    lines.push(empty);
  }
  el('cart').replaceChildren(...lines);
  if (restoreFocus) {
    const controls = [...el('cart').querySelectorAll('button:not(:disabled)')];
    (controls.find((control) => control.dataset.quantity === restoreFocus) ?? controls[0]
      ?? el('cart').querySelector('a') ?? el('bag-dialog').querySelector('[data-close]')).focus();
  }
  el('total').textContent = money([...cart.values()].reduce((sum, item) => sum + item.unitPrice * item.qty, 0));
  el('lat').disabled = el('lon').disabled = locked();
  el('reserve').disabled = busy || !count || Boolean(hold) || pending?.route === 'checkout';
  el('checkout').disabled = busy || !count || pending?.route === 'reservations';
  el('reserve').textContent = pending?.route === 'reservations' ? 'Retry reservation' : 'Reserve for 5 minutes';
  el('checkout').textContent = pending?.route === 'checkout' ? 'Retry checkout' : hold ? 'Check out reserved bag' : 'Checkout';
  el('reset').hidden = !hold;
  el('reset').disabled = busy || Boolean(pending);
  updateAddButtons();
  updateHoldTimer();
}

function updateHoldTimer() {
  const timer = el('hold-timer');
  timer.hidden = !hold;
  if (!hold) return;
  const remaining = Math.max(0, Math.ceil((Date.parse(hold.expiresAt) - Date.now()) / 1000));
  if (remaining === 0 && !pending && !busy) {
    hold = undefined;
    showStatus('Your hold expired. You can try to reserve the bag again.');
    save();
    renderBag();
    void refresh();
    return;
  }
  const value = Math.floor(remaining / 60) + ':' + String(remaining % 60).padStart(2, '0');
  timer.textContent = remaining ? 'Stock held for ' + value : 'Checking the outcome of your reservation';
}

async function refresh() {
  try {
    const { res, data } = await api('/catalog');
    if (!res.ok || !Array.isArray(data.items)) throw Error();
    items = data.items.map((item, index) => ({ ...item, ...styleFor(item.skuId, index) }));
    loadState = 'ready';
    el('connection').textContent = 'Live inventory';
  } catch {
    loadState = 'failed';
    el('connection').textContent = 'Inventory connection unavailable';
  }
  el('hero-product').hidden = !items.some((item) => item.skuId === 'SKU-01');
  renderCatalog();
  renderBag();
}

function renderOrder(data) {
  const status = orderStatuses[data.status] ?? [data.status, ''];
  const target = el('order');
  target.replaceChildren(node('h3', status[0]), node('p', status[1]), node('p', 'Order ' + data.orderId),
    node('p', 'Total ' + money(data.amount)));
  if (data.status !== 'CONFIRMED') return;
  const shipments = node('ol');
  for (const shipment of data.shipments) {
    const lines = shipment.lines.map(({ skuId, qty }) => styleFor(skuId).name + ' (' + skuId + ') × ' + qty);
    shipments.append(node('li', shipment.nodeId + ' · ' + lines.join(', ')));
  }
  target.append(node('p', data.shipments.length + (data.shipments.length === 1 ? ' shipment' : ' shipments')), shipments);
}

async function track(id) {
  const version = ++tracking;
  trackingId = id;
  const target = el('order');
  target.textContent = 'Loading order…';
  try {
    for (let attempt = 0; attempt < 90 && version === tracking; attempt++) {
      const { res, data } = await api('/orders/' + encodeURIComponent(id));
      if (version !== tracking) return;
      if (!res.ok) throw Error(res.status === 404 ? 'Order not found. Check the order ID and try again.' : 'Order lookup is temporarily unavailable.');
      renderOrder(data);
      if (data.status === 'CONFIRMED') {
        const result = await api('/orders/' + encodeURIComponent(id) + '/allocation-explanation').catch(() => null);
        if (version === tracking && result?.res.ok) {
          const plan = result.data.allocation;
          target.append(node('p', 'Fulfilment plan: ' + (plan.totalDistanceMeters / 1000).toFixed(1)
            + ' km total' + (plan.optimal ? ' · Optimal allocation' : '') + '.'));
        }
        return;
      }
      if (['PAYMENT_DECLINED', 'FAILED_VOIDED'].includes(data.status)) return;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    if (version === tracking) target.append(node('p', 'Still processing. Find this order again for the latest status.'));
  } catch (error) {
    if (version === tracking) target.textContent = error.message;
  } finally {
    if (version === tracking) trackingId = undefined;
  }
}

function openTracking(id = lastOrder) {
  openDialog('order-dialog');
  if (id && trackingId !== id) {
    el('order-id').value = id;
    void track(id);
  }
}

async function submit(route) {
  if (busy || !cart.size || (pending && pending.route !== route)) return;
  if (!pending) {
    if (!(route === 'checkout' && hold) && (!el('lat').checkValidity() || !el('lon').checkValidity())) {
      el('lat').closest('details').open = true;
      el('lat').reportValidity() && el('lon').reportValidity();
      return;
    }
    const cartBody = {
      lines: [...cart.values()].map(({ skuId, qty }) => ({ skuId, qty })),
      destination: { lat: Number(el('lat').value), lon: Number(el('lon').value) },
    };
    const payload = route === 'checkout' && hold ? { reservationId: hold.reservationId } : { cart: cartBody };
    pending = { route, key: crypto.randomUUID(), body: JSON.stringify(payload) };
    save();
  }
  busy = true;
  renderBag();
  showStatus(route === 'checkout' ? 'Submitting your order…' : 'Reserving your bag…');
  try {
    const { res, data } = await api('/' + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': pending.key }, body: pending.body,
    });
    if (data.code === 'REQUEST_RETRY' || (res.status >= 500 && data.code !== 'INVENTORY_BUSY')) throw Error();
    pending = undefined;
    if (route === 'reservations' && res.status === 201) {
      hold = data;
      showStatus('Your bag is reserved. Check out before the hold expires.');
    } else if (data.orderId) {
      hold = undefined;
      cart.clear();
      lastOrder = data.orderId;
      showStatus();
      openTracking(lastOrder);
    } else {
      if (['RESERVATION_EXPIRED', 'RESERVATION_UNAVAILABLE'].includes(data.code)) hold = undefined;
      showStatus(errors[data.code] ?? 'The request was rejected. Review your bag and try again.');
    }
    save();
  } catch {
    showStatus('The result is unresolved. Use the retry button to check the same request safely.');
  } finally {
    busy = false;
    renderBag();
    void refresh();
  }
}

function setCategory(next) {
  category = next;
  limit = pageSize;
  for (const filter of document.querySelectorAll('[data-filter]')) {
    filter.setAttribute('aria-pressed', String(filter.dataset.filter === next));
  }
  for (const link of document.querySelectorAll('[data-category]')) {
    if (link.dataset.category === next) link.setAttribute('aria-current', 'true');
    else link.removeAttribute('aria-current');
  }
  renderCatalog();
}

for (const button of document.querySelectorAll('[data-close]')) button.onclick = () => button.closest('dialog').close();
for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
}
for (const button of document.querySelectorAll('[data-filter]')) button.onclick = () => setCategory(button.dataset.filter);
for (const link of document.querySelectorAll('[data-category]')) {
  link.onclick = () => {
    el('search').value = '';
    setCategory(link.dataset.category);
  };
}
for (const target of [document.querySelector('.hero-frame'), el('product-detail')]) attachTilt(target);
el('hero-product').onclick = () => openProduct(items.find((item) => item.skuId === 'SKU-01'));
el('search-open').onclick = () => {
  el('search').focus({ preventScroll: true });
  el('search').scrollIntoView({ block: 'center' });
};
el('search').oninput = el('sort').onchange = () => { limit = pageSize; renderCatalog(); };
el('more').onclick = () => {
  const previousLimit = limit;
  limit += pageSize;
  renderCatalog();
  el('catalog').children[previousLimit]?.querySelector('button')?.focus({ preventScroll: true });
};
el('bag-open').onclick = () => openDialog('bag-dialog');
el('track-top').onclick = el('track-footer').onclick = () => openTracking();
el('lat').onchange = el('lon').onchange = save;
el('reserve').onclick = () => submit('reservations');
el('checkout').onclick = () => submit('checkout');
el('reset').onclick = () => {
  hold = undefined;
  cart.clear();
  showStatus('Your previous hold will expire automatically.');
  save();
  renderBag();
  void refresh();
};
el('lookup').onsubmit = (event) => {
  event.preventDefault();
  const id = el('order-id').value.trim();
  if (id) void track(id);
};
restore();
renderBag();
setInterval(updateHoldTimer, 1000);
void refresh();
