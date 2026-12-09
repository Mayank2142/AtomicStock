import { setupAccount } from './account.js?v=3';
import { defaultDelivery, setupDelivery } from './delivery.js?v=3';

const el = (id) => document.getElementById(id);
const configuration = fetch('/storefront-config', { signal: AbortSignal.timeout(8000) })
  .then((response) => response.ok ? response.json() : {})
  .catch(() => ({}));
const formatters = new Map();
function money(minorUnits, currency = 'INR') {
  if (!formatters.has(currency)) {
    formatters.set(currency, new Intl.NumberFormat('en-IN', { style: 'currency', currency }));
  }
  return formatters.get(currency).format(minorUnits / 100);
}
const styles = [
  { name: 'Canvas Chore Jacket', category: 'outerwear', color: 'Oat', photo: 'chore', description: 'A relaxed utility layer with a clean collar and roomy patch pockets.' },
  { name: 'Heavyweight Crew Tee', category: 'essentials', color: 'Ivory', photo: 'tee', description: 'A structured crew neck with an easy fit and a clean finish.' },
  { name: 'Pleated Straight Trouser', category: 'bottoms', color: 'Espresso', photo: 'trouser', description: 'A straight-leg trouser with a front pleat and a full-length drape.' },
  { name: 'Court Low Sneaker', category: 'footwear', color: 'Dark Brown', photo: 'court', description: 'A low-profile court sneaker with a gum sole and understated stitching.' },
  { name: 'Quilted Liner Jacket', category: 'outerwear', color: 'Olive', photo: 'liner', description: 'A quilted zip-front layer with an easy, collarless cut.' },
  { name: 'Cotton Mock Neck', category: 'essentials', color: 'Washed Black', photo: 'mockneck', description: 'A long-sleeve cotton top with a soft, raised neckline.' },
  { name: 'Straight Leg Jean', category: 'bottoms', color: 'Mid Indigo', photo: 'denim', description: 'Clean indigo denim in a straight cut through the leg.' },
  { name: 'Suede Court Sneaker', category: 'footwear', color: 'Cream', photo: 'suede', description: 'Soft suede uppers and a gum sole in a tonal cream finish.' },
  { name: 'Brushed Cotton Overshirt', category: 'outerwear', color: 'Tobacco', photo: 'overshirt', description: 'A button-front overshirt with a brushed finish and patch pockets.' },
  { name: 'Merino Crew Sweater', category: 'essentials', color: 'Burgundy', photo: 'merino', description: 'A fine merino crewneck with ribbed cuffs and hem.' },
  { name: 'Tapered Twill Trouser', category: 'bottoms', color: 'Sandstone', photo: 'twill', description: 'Easy cotton twill with a soft pleat and a tapered cut.' },
  { name: 'Leather Penny Loafer', category: 'footwear', color: 'Espresso', photo: 'loafer', description: 'Polished leather with a classic penny strap and stacked sole.' },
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
  INVALID_CART: 'Review the quantities in your bag.',
};
const storeKey = 'atomicstock-shop';
const legacyKey = 'atomicstock-pending';
const cart = new Map();
const pageSize = 12;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const tiltMotion = matchMedia('(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)');
const compactOrbit = matchMedia('(max-width: 759px)');
const reveal = new IntersectionObserver((entries, observer) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    if (!reducedMotion.matches) entry.target.classList.add('card-enter');
    observer.unobserve(entry.target);
  }
}, { threshold: .18 });
let items = [];
let loadState = 'loading';
let category = 'all';
let limit = pageSize;
let hold;
let pending;
let lastOrder;
let delivery = defaultDelivery;
let busy = false;
let tracking = 0;
let trackingId;
let previewId;
let toastTimer;
let lastAddedId;

const orbit = {
  cards: [], geometry: null, phase: .025, frame: 0, previousTime: 0,
  visible: false, hovered: false, paused: false,
};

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

function quantityButton(symbol, label, className) {
  const button = node('button', '', className);
  button.type = 'button';
  button.setAttribute('aria-label', label);
  const glyph = node('span', symbol, 'quantity-glyph');
  glyph.setAttribute('aria-hidden', 'true');
  button.append(glyph);
  return button;
}

async function api(path, options) {
  const timeout = options?.method === 'POST' ? 45_000 : 12_000;
  const res = await fetch(path, { ...options, cache: 'no-store', signal: AbortSignal.timeout(timeout) });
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

function attachTilt(target, touchPreview = false) {
  const strength = Number(target.dataset.strength || 7);
  target.addEventListener('pointermove', (event) => {
    const touch = touchPreview && event.pointerType === 'touch' && event.target.closest('.preview-photo');
    if (reducedMotion.matches || (!touch && (!tiltMotion.matches || event.pointerType !== 'mouse'))) return;
    const bounds = target.getBoundingClientRect();
    const horizontal = (event.clientX - bounds.left) / bounds.width;
    const vertical = (event.clientY - bounds.top) / bounds.height;
    target.style.setProperty('--rx', ((1 - vertical * 2) * strength).toFixed(2) + 'deg');
    target.style.setProperty('--ry', ((horizontal * 2 - 1) * strength).toFixed(2) + 'deg');
    target.style.setProperty('--light-x', (horizontal * 100).toFixed(1) + '%');
    target.style.setProperty('--light-y', (vertical * 100).toFixed(1) + '%');
    target.classList.add('is-tilting');
  });
  for (const name of ['pointerleave', 'pointercancel', 'pointerup']) {
    target.addEventListener(name, (event) => {
      if (name === 'pointerup' && event.pointerType === 'mouse') return;
      target.classList.remove('is-tilting');
      target.style.removeProperty('--rx');
      target.style.removeProperty('--ry');
    });
  }
}

// One animation loop, with cached geometry. No catalog reads or layout reads per frame.
function orbitPoint(progress, geometry) {
  const { left, top, width, height, radius } = geometry;
  const horizontal = width - 2 * radius;
  const vertical = height - 2 * radius;
  const arc = Math.PI * radius / 2;
  let distance = progress * geometry.perimeter;
  const segments = [horizontal, arc, vertical, arc, horizontal, arc, vertical, arc];
  let segment = 0;
  while (segment < 7 && distance > segments[segment]) distance -= segments[segment++];
  const right = left + width;
  const bottom = top + height;
  if (segment === 0) return [left + radius + distance, top];
  if (segment === 2) return [right, top + radius + distance];
  if (segment === 4) return [right - radius - distance, bottom];
  if (segment === 6) return [left, bottom - radius - distance];
  const angle = (segment - 3) * Math.PI / 4 + distance / radius;
  const cx = segment < 4 ? right - radius : left + radius;
  const cy = segment === 1 || segment === 7 ? top + radius : bottom - radius;
  return [cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius];
}

function positionOrbit() {
  if (!orbit.geometry || compactOrbit.matches) return;
  for (const [index, card] of orbit.cards.entries()) {
    const progress = (orbit.phase + index / orbit.cards.length) % 1;
    const [x, y] = orbitPoint(progress, orbit.geometry);
    const angle = reducedMotion.matches ? 0 : Math.sin(progress * Math.PI * 2) * 4;
    card.style.transform = `translate3d(${(x - orbit.geometry.cardWidth / 2).toFixed(2)}px, ${(y - orbit.geometry.cardHeight / 2).toFixed(2)}px, 0) rotateZ(${angle.toFixed(2)}deg) rotateY(${(angle * 1.5).toFixed(2)}deg)`;
  }
}

function orbitTick(time) {
  const elapsed = orbit.previousTime ? Math.min((time - orbit.previousTime) / 1000, .05) : 0;
  orbit.previousTime = time;
  orbit.phase = (orbit.phase + elapsed * 11 / orbit.geometry.perimeter) % 1;
  positionOrbit();
  orbit.frame = requestAnimationFrame(orbitTick);
}

function syncOrbitMotion() {
  const staticLayout = reducedMotion.matches || compactOrbit.matches;
  const shouldPlay = orbit.cards.length && orbit.geometry && !staticLayout && orbit.visible
    && !document.hidden && !orbit.paused && !orbit.hovered
    && !el('hero-orbit').contains(document.activeElement) && !document.querySelector('dialog[open]');
  if (!shouldPlay && orbit.frame) {
    cancelAnimationFrame(orbit.frame);
    orbit.frame = 0;
    orbit.previousTime = 0;
  } else if (shouldPlay && !orbit.frame) {
    orbit.previousTime = 0;
    orbit.frame = requestAnimationFrame(orbitTick);
  }
  const hero = document.querySelector('.hero-frame');
  hero.classList.toggle('is-motion-paused', !shouldPlay);
  hero.dataset.motion = staticLayout ? 'static' : shouldPlay ? 'running' : 'paused';
  const toggle = el('orbit-toggle');
  toggle.hidden = !orbit.cards.length || staticLayout;
  toggle.setAttribute('aria-pressed', String(orbit.paused));
  toggle.querySelector('span').textContent = orbit.paused ? 'Resume motion' : 'Pause motion';
  toggle.querySelector('use').setAttribute('href', orbit.paused ? '#i-play' : '#i-pause');
}

function layoutOrbit() {
  if (orbit.cards.length && !compactOrbit.matches) {
    const stage = document.querySelector('.hero-stage');
    const cardWidth = orbit.cards[0].offsetWidth;
    const cardHeight = Math.max(...orbit.cards.map((card) => card.offsetHeight));
    const left = cardWidth / 2 + 25;
    const top = cardHeight / 2 + 24;
    const width = Math.max(1, stage.clientWidth - left * 2);
    const height = Math.max(1, stage.clientHeight - top * 2);
    const copy = document.querySelector('.hero-copy');
    // Keep rounded corners outside the copy, including the rotating cards' edges.
    const clearance = Math.min(copy.offsetLeft - cardWidth - 25, copy.offsetTop - cardHeight - 24);
    const radius = Math.min(84, width / 4, height / 4, Math.max(6, clearance * 2 - 14));
    orbit.geometry = { left, top, width, height, radius, cardWidth, cardHeight,
      perimeter: 2 * (width + height - 4 * radius) + 2 * Math.PI * radius };
    const track = document.querySelector('.orbit-track');
    track.style.inset = `${top}px ${left}px`;
    track.style.borderRadius = radius + 'px';
    positionOrbit();
  }
  syncOrbitMotion();
}

function orbitCard(item) {
  const entry = node('li', '', 'orbit-item');
  entry.dataset.sku = item.skuId;
  entry.dataset.strength = '9';
  const card = node('div', '', 'orbit-card');
  const preview = node('button', '', 'orbit-preview');
  preview.type = 'button';
  preview.setAttribute('aria-label', 'View ' + item.name + ', ' + item.skuId);
  preview.onclick = () => openProduct(items.find((product) => product.skuId === item.skuId) ?? item);
  const image = photo(item, true);
  image.width = 240;
  image.height = 211;
  const info = node('span', '', 'orbit-info');
  info.append(node('span', item.name, 'orbit-name'));
  if (Number.isFinite(item.unitPrice)) info.append(node('span', money(item.unitPrice, item.currency), 'orbit-price'));
  preview.append(image, info);
  const stockKnown = Number.isFinite(item.sellable);
  const stock = node('span', !stockKnown ? 'Inventory unavailable' : item.sellable === 0 ? 'Sold out'
    : item.sellable <= 5 ? 'Only ' + item.sellable + ' left' : item.sellable + ' available', 'orbit-stock');
  stock.classList.toggle('is-low', stockKnown && item.sellable <= 5);
  const add = quantityButton('+', 'Add ' + item.name + ' to bag', 'quick-add orbit-add');
  add.dataset.add = item.skuId;
  add.onclick = () => {
    const current = items.find((product) => product.skuId === item.skuId);
    if (current && changeQuantity(current, 1)) notifyAdded(current);
  };
  card.append(preview, add, stock);
  entry.append(card);
  entry.addEventListener('pointerenter', (event) => {
    if (event.pointerType === 'touch') return;
    orbit.hovered = true;
    syncOrbitMotion();
  });
  entry.addEventListener('pointerleave', () => {
    orbit.hovered = false;
    syncOrbitMotion();
  });
  attachTilt(entry);
  return entry;
}

function renderOrbit() {
  const list = el('hero-orbit');
  const focused = document.activeElement;
  const focusedId = list.contains(focused) ? focused.closest('[data-sku]')?.dataset.sku : undefined;
  const wasAdd = focused?.hasAttribute('data-add');
  const scrollLeft = list.scrollLeft;
  // One live SKU per existing style, rather than repeating the 50-SKU catalog.
  const seen = new Set();
  const featured = loadState === 'ready' ? items.filter((item) => {
    if (seen.has(item.photo)) return false;
    seen.add(item.photo);
    return true;
  }).slice(0, styles.length) : [];
  orbit.cards = featured.map(orbitCard);
  orbit.hovered = false;
  list.replaceChildren(...orbit.cards);
  list.scrollLeft = scrollLeft;
  list.setAttribute('aria-busy', String(loadState === 'loading'));
  el('orbit-status').textContent = loadState === 'failed' ? 'The edit will return when live inventory reconnects.'
    : loadState === 'loading' ? 'Curating the edit from live inventory…'
    : !featured.length ? 'A new edit is on its way. Check back soon.'
    : compactOrbit.matches ? 'Swipe to explore. Tap a piece to make it yours.'
    : 'An edit in motion. Explore a piece, make it yours.';
  const heroProduct = el('hero-product');
  const look = featured.find((item) => item.photo === 'chore') ?? featured[0];
  heroProduct.hidden = !look;
  heroProduct.onclick = look ? () => openProduct(look) : null;
  if (look) {
    heroProduct.querySelector('strong').textContent = look.name;
    heroProduct.setAttribute('aria-label', 'Shop the look: ' + look.name);
  }
  layoutOrbit();
  if (focusedId) {
    const entry = orbit.cards.find((card) => card.dataset.sku === focusedId);
    (entry?.querySelector(wasAdd ? '[data-add]' : '.orbit-preview')
      ?? document.querySelector('.hero-actions a')).focus({ preventScroll: true });
  }
  updateAddButtons();
}

function save() {
  try {
    sessionStorage.setItem(storeKey, JSON.stringify({
      cart: [...cart], hold, pending, lastOrder, delivery,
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
    for (const [id, line] of state.cart) cart.set(id, { ...styleFor(id), currency: 'USD', ...line });
    hold = state.hold;
    pending = state.pending;
    lastOrder = state.lastOrder;
    delivery = state.delivery ?? defaultDelivery;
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
  lastAddedId = item.skuId;
  const message = item.name + ' added to your bag';
  const content = node('div');
  const view = node('button', 'View bag');
  view.type = 'button';
  view.onclick = () => {
    toast.hidden = true;
    openDialog('bag-dialog');
  };
  content.append(icon('check'), node('p', message), view);
  toast.replaceChildren(content);
  toast.hidden = false;
  el('bag-added').replaceChildren(icon('check'), node('span', message));
  el('bag-added').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    if (!toast.contains(document.activeElement)) toast.hidden = true;
  }, 5000);
  const counter = el('bag-count');
  counter.classList.remove('bump');
  requestAnimationFrame(() => counter.classList.add('bump'));
}

const itemCount = () => [...cart.values()].reduce((sum, line) => sum + line.qty, 0);
const locked = () => busy || Boolean(hold || pending);

function canAdd(item, count = itemCount()) {
  return loadState === 'ready' && !locked() && item && Number.isFinite(item.unitPrice) && Number.isFinite(item.sellable)
    && (cart.get(item.skuId)?.qty ?? 0) < Math.min(item.sellable, 500) && count < 2000;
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
  syncOrbitMotion();
}

setupAccount(el, configuration, openDialog);
const startLocationPrompt = setupDelivery(el, configuration, () => delivery, (selection) => {
  if (locked()) return false;
  delivery = selection;
  save();
  renderBag();
  return true;
});

const filmDialog = el('film-dialog');
const filmShots = [...filmDialog.querySelectorAll('.film-shot')];
const sceneButtons = [...filmDialog.querySelectorAll('[data-scene]')];
const sceneDuration = 3800;
let sceneIndex = 0;
let filmTimer;
filmDialog.style.setProperty('--scene-duration', sceneDuration + 'ms');

function showScene(index) {
  sceneIndex = index;
  for (const [position, shot] of filmShots.entries()) {
    const active = position === index;
    shot.hidden = !active;
    sceneButtons[position].setAttribute('aria-pressed', String(active));
  }
}

function setFilmPlaying(playing) {
  clearInterval(filmTimer);
  filmDialog.classList.toggle('is-playing', playing);
  el('film-toggle').textContent = playing ? 'Pause' : 'Play';
  if (playing) {
    filmTimer = setInterval(() => showScene((sceneIndex + 1) % filmShots.length), sceneDuration);
  }
}

el('film-open').onclick = () => {
  showScene(0);
  openDialog('film-dialog');
  setFilmPlaying(!reducedMotion.matches);
};
el('film-toggle').onclick = () => setFilmPlaying(!filmDialog.classList.contains('is-playing'));
for (const button of sceneButtons) {
  button.onclick = () => {
    setFilmPlaying(false);
    showScene(Number(button.dataset.scene));
  };
}
filmDialog.addEventListener('close', () => setFilmPlaying(false));
reducedMotion.addEventListener('change', () => { if (reducedMotion.matches) setFilmPlaying(false); });

function productCard(item, index) {
  const card = node('article', '', 'product-card');
  card.style.setProperty('--enter-delay', (index % 4) * 45 + 'ms');
  const art = node('div', '', 'product-art');
  const cover = node('button', '', 'product-image-button');
  cover.type = 'button';
  cover.setAttribute('aria-label', 'View ' + item.name + ', ' + item.skuId);
  cover.append(photo(item));
  cover.onclick = () => openProduct(item);
  art.append(cover);
  if (item.sellable <= 5) art.append(node('span', item.sellable ? 'Low stock' : 'Sold out', 'product-chip'));
  const add = quantityButton('+', 'Add ' + item.name + ' to bag', 'quick-add');
  add.dataset.add = item.skuId;
  add.onclick = () => { if (changeQuantity(item, 1)) notifyAdded(item); };
  art.append(add);
  const meta = node('div', '', 'product-meta');
  const copy = node('div');
  const title = node('button', item.name, 'product-name');
  title.type = 'button';
  title.onclick = () => openProduct(item);
  copy.append(title, node('p', item.color + ' · ' + item.skuId, 'product-subtitle'));
  meta.append(copy, node('span', money(item.unitPrice, item.currency), 'product-price'));
  card.append(art, meta);
  attachTilt(card);
  reveal.observe(card);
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
  reveal.disconnect();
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
    const item = items.find((item) => item.skuId === button.dataset.add);
    const quantity = cart.get(button.dataset.add)?.qty ?? 0;
    button.disabled = !canAdd(item, count);
    button.classList.toggle('is-added', quantity > 0);
    const label = !item ? 'Inventory unavailable' : loadState !== 'ready' ? item.name + ': inventory unavailable'
      : item.sellable === 0 ? item.name + ': sold out'
      : locked() ? item.name + ': review your current bag'
      : quantity ? `${item.name}: ${quantity} in bag. Add one more` : 'Add ' + item.name + ' to bag';
    button.setAttribute('aria-label', label);
    button.title = label;
  }
  const preview = el('preview-add');
  if (preview) {
    const item = items.find((product) => product.skuId === previewId);
    preview.disabled = !canAdd(item, count);
    const quantity = cart.get(previewId)?.qty ?? 0;
    preview.textContent = loadState !== 'ready' ? 'Inventory unavailable' : locked() ? 'Review your current bag'
      : !item?.sellable ? 'Sold out' : !canAdd(item, count) ? 'Bag limit reached'
      : quantity ? `Add another · ${quantity} in bag` : 'Add to bag';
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
    node('strong', money(item.unitPrice, item.currency)), node('p', item.description),
    node('p', item.sellable + ' available in live inventory'), add);
  detail.replaceChildren(photoFrame, copy);
  updateAddButtons();
  openDialog('product-dialog');
}

function renderBag() {
  const count = itemCount();
  el('bag-count').textContent = count;
  el('bag-open').setAttribute('aria-label', 'Shopping bag, ' + count + (count === 1 ? ' item' : ' items'));
  if (!cart.has(lastAddedId)) el('bag-added').hidden = true;
  const restoreFocus = document.activeElement?.dataset.quantity;
  const lines = [...cart.values()].map((line) => {
    const item = items.find((product) => product.skuId === line.skuId) ?? line;
    const row = node('div', '', 'cart-line');
    const copy = node('div');
    const stepper = node('div', '', 'stepper');
    const minus = quantityButton('−', 'Remove one ' + line.name);
    const plus = quantityButton('+', 'Add one ' + line.name);
    minus.dataset.quantity = line.skuId + '-minus';
    plus.dataset.quantity = line.skuId + '-plus';
    minus.disabled = locked();
    plus.disabled = !canAdd(item, count);
    minus.onclick = () => changeQuantity(item, -1);
    plus.onclick = () => changeQuantity(item, 1);
    stepper.append(minus, node('span', String(line.qty)), plus);
    copy.append(node('h3', line.name), node('p', line.color + ' · ' + line.skuId), stepper);
    row.append(photo(line), copy, node('strong', money(line.unitPrice * line.qty, line.currency)));
    return row;
  });
  if (!lines.length) {
    const empty = node('div', '', 'empty-bag');
    const shop = node('a', 'Explore the collection', 'button button-outline');
    shop.href = '#collection';
    shop.onclick = () => el('bag-dialog').close();
    empty.append(icon('bag'), node('p', 'Your bag is empty.'), shop);
    lines.push(empty);
  }
  el('cart').replaceChildren(...lines);
  if (restoreFocus) {
    const controls = [...el('cart').querySelectorAll('button:not(:disabled)')];
    (controls.find((control) => control.dataset.quantity === restoreFocus) ?? controls[0]
      ?? el('cart').querySelector('a') ?? el('bag-dialog').querySelector('[data-close]')).focus();
  }
  const subtotal = [...cart.values()].reduce((sum, item) => sum + item.unitPrice * item.qty, 0);
  el('total').textContent = money(hold?.amount ?? subtotal, hold?.currency ?? cart.values().next().value?.currency);
  el('bag-delivery').hidden = !count;
  el('delivery-summary').textContent = delivery.label;
  el('delivery-open').disabled = locked();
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
    items = data.items.map((item, index) => ({ ...item, ...styleFor(item.skuId, index), currency: data.currency }));
    if (!locked() && cart.size) {
      for (const item of items) {
        const line = cart.get(item.skuId);
        if (line) cart.set(item.skuId, { ...item, qty: line.qty });
      }
      save();
    }
    loadState = 'ready';
    el('connection').textContent = 'Live inventory';
  } catch {
    loadState = 'failed';
    el('connection').textContent = 'Inventory connection unavailable';
  }
  renderOrbit();
  renderCatalog();
  renderBag();
}

function renderOrder(data) {
  const status = orderStatuses[data.status] ?? [data.status, ''];
  const target = el('order');
  target.replaceChildren(node('h3', status[0]), node('p', status[1]), node('p', 'Order ' + data.orderId),
    node('p', 'Total ' + money(data.amount, data.currency)));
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
    const cartBody = {
      lines: [...cart.values()].map(({ skuId, qty }) => ({ skuId, qty })),
      destination: delivery.point,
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
    const settledVoid = route === 'checkout' && res.status === 503 && data.status === 'FAILED_VOIDED' && data.orderId;
    if (data.code === 'REQUEST_RETRY' || (res.status >= 500 && data.code !== 'INVENTORY_BUSY' && !settledVoid)) throw Error();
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
  dialog.addEventListener('close', syncOrbitMotion);
}
for (const button of document.querySelectorAll('[data-filter]')) button.onclick = () => setCategory(button.dataset.filter);
for (const link of document.querySelectorAll('[data-category]')) {
  link.onclick = () => {
    el('search').value = '';
    setCategory(link.dataset.category);
  };
}
attachTilt(el('product-detail'), true);
el('orbit-toggle').onclick = () => {
  orbit.paused = !orbit.paused;
  syncOrbitMotion();
};
el('hero-orbit').addEventListener('focusin', syncOrbitMotion);
el('hero-orbit').addEventListener('focusout', () => queueMicrotask(syncOrbitMotion));
new ResizeObserver(layoutOrbit).observe(document.querySelector('.hero-stage'));
new IntersectionObserver(([entry]) => {
  orbit.visible = entry.isIntersecting;
  syncOrbitMotion();
}, { threshold: .05 }).observe(document.querySelector('.hero-stage'));
const dialogObserver = new MutationObserver(syncOrbitMotion);
for (const dialog of document.querySelectorAll('dialog')) {
  dialogObserver.observe(dialog, { attributes: true, attributeFilter: ['open'] });
}
compactOrbit.addEventListener('change', () => {
  if (orbit.cards.length) {
    el('orbit-status').textContent = compactOrbit.matches ? 'Swipe to explore. Tap a piece to make it yours.'
      : 'An edit in motion. Explore a piece, make it yours.';
  }
  layoutOrbit();
});
reducedMotion.addEventListener('change', () => {
  if (reducedMotion.matches) orbit.phase = .025;
  layoutOrbit();
});
document.addEventListener('visibilitychange', () => {
  syncOrbitMotion();
  if (document.hidden) setFilmPlaying(false);
});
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
const storeInfo = el('store-info');
document.addEventListener('click', (event) => {
  if (storeInfo.open && !storeInfo.contains(event.target)) storeInfo.open = false;
});
storeInfo.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !storeInfo.open) return;
  storeInfo.open = false;
  storeInfo.querySelector('summary').focus();
  event.preventDefault();
  event.stopPropagation();
});
el('track-top').onclick = () => {
  storeInfo.open = false;
  storeInfo.querySelector('summary').focus({ preventScroll: true });
  openTracking();
};
el('track-footer').onclick = () => openTracking();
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
if (!locked()) startLocationPrompt();
setInterval(updateHoldTimer, 1000);
void refresh();
