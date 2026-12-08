const el = (id) => document.getElementById(id);
const money = (cents) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100);
let items = [];
const cart = new Map();
let hold;
let pending;
let busy = false;
let tracking = 0;

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}

async function api(path, options) {
  const res = await fetch(path, { ...options, signal: AbortSignal.timeout(12000) });
  const data = await res.json();
  return { res, data };
}

function render() {
  const locked = busy || Boolean(hold || pending);
  const query = el('search').value.trim().toLowerCase();
  const visible = items.filter((item) => item.skuId.toLowerCase().includes(query));
  el('catalog').replaceChildren(...visible.map((item) => {
    const row = node('div', '', 'item');
    const label = node('div', item.skuId);
    label.append(node('small', `${money(item.unitPrice)} · ${item.sellable} available`));
    const add = node('button', 'Add', 'secondary');
    add.setAttribute('aria-label', `Add ${item.skuId}`);
    add.disabled = locked || (cart.get(item.skuId)?.qty ?? 0) >= Math.min(item.sellable, 500)
      || [...cart.values()].reduce((sum, line) => sum + line.qty, 0) >= 2000;
    add.onclick = () => { cart.set(item.skuId, { ...item, qty: (cart.get(item.skuId)?.qty ?? 0) + 1 }); render(); };
    row.append(label, add);
    return row;
  }));
  if (!visible.length) el('catalog').append(node('p', items.length ? 'No matching SKUs.' : 'No catalog items. Seed the database to begin.'));
  el('cart').replaceChildren(...[...cart.values()].map(({skuId, qty}) => {
    const row = node('div', '', 'item');
    const remove = node('button', 'Remove', 'secondary');
    remove.setAttribute('aria-label', `Remove one ${skuId}`);
    remove.disabled = locked;
    remove.onclick = () => { if (qty === 1) cart.delete(skuId); else cart.get(skuId).qty--; render(); };
    row.append(node('span', `${skuId} × ${qty}`), remove);
    return row;
  }));
  if (!cart.size) el('cart').append(node('p', 'Your cart is empty.'));
  el('total').textContent = money([...cart.values()].reduce((sum, item) => sum + item.unitPrice * item.qty, 0));
  el('lat').disabled = el('lon').disabled = locked;
  el('reserve').disabled = busy || !cart.size || Boolean(hold) || pending?.route === 'checkout';
  el('checkout').disabled = busy || !cart.size || pending?.route === 'reservations';
  el('reserve').textContent = pending?.route === 'reservations' ? 'Retry reservation' : 'Reserve for 5 minutes';
  el('checkout').textContent = pending?.route === 'checkout' ? 'Retry checkout' : hold ? 'Check out reservation' : 'Check out';
  el('reset').hidden = !hold;
  el('reset').disabled = busy || Boolean(pending);
}

async function refresh() {
  try {
    const {res, data} = await api('/catalog');
    if (!res.ok) throw Error();
    items = data.items;
    el('connection').textContent = 'Live inventory';
  } catch {
    el('connection').textContent = 'Inventory unavailable';
  }
  render();
}

async function track(id) {
  const version = ++tracking;
  const target = el('order');
  target.textContent = 'Loading order…';
  try {
    for (let attempt = 0; attempt < 75 && version === tracking; attempt++) {
      const {res, data} = await api(`/orders/${encodeURIComponent(id)}`);
      if (version !== tracking) return;
      if (!res.ok) throw Error(data.code || 'Order lookup failed.');
      target.replaceChildren(node('h3', data.status), node('p', `Order ${data.orderId} · ${money(data.amount)}`));
      if (data.status === 'CONFIRMED') {
        const list = node('ul');
        for (const shipment of data.shipments) {
          list.append(node('li', `${shipment.nodeId} · ${shipment.lines.map((line) => `${line.skuId} × ${line.qty}`).join(', ')}`));
        }
        target.append(list);
        const result = await api(`/orders/${encodeURIComponent(id)}/allocation-explanation`).catch(() => null);
        if (version === tracking && result?.res.ok) {
          const plan = result.data.allocation;
          target.append(node('p', `Allocation: ${plan.nodeIds.length} shipment(s), ${(plan.totalDistanceMeters / 1000).toFixed(1)} km total${plan.optimal ? ' · optimal plan' : ''}.`));
        }
        return;
      }
      if (['PAYMENT_DECLINED', 'FAILED_VOIDED'].includes(data.status)) return;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    if (version === tracking) target.append(node('p', 'Still processing. Look up the same order to refresh its status.'));
  } catch (error) {
    if (version === tracking) target.textContent = error.message;
  }
}

async function submit(route) {
  if (busy || (pending && pending.route !== route)) return;
  if (!pending) {
    if (!el('lat').value || !el('lon').value || !el('lat').reportValidity() || !el('lon').reportValidity()) return;
    const cartBody = { lines: [...cart.values()].map(({skuId, qty}) => ({skuId, qty})),
      destination: {lat: Number(el('lat').value), lon: Number(el('lon').value)} };
    const payload = route === 'checkout' && hold ? { reservationId: hold.reservationId } : { cart: cartBody };
    pending = { route, key: crypto.randomUUID(), body: JSON.stringify(payload) };
    sessionStorage.setItem('atomicstock-pending', JSON.stringify({pending, hold, cart: [...cart]}));
  }
  busy = true;
  render();
  el('status').textContent = 'Submitting…';
  try {
    const {res, data} = await api('/' + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': pending.key }, body: pending.body,
    });
    if (data.code === 'REQUEST_RETRY' || [502, 504].includes(res.status)) throw Error();
    pending = undefined;
    sessionStorage.removeItem('atomicstock-pending');
    if (route === 'reservations' && res.status === 201) {
      hold = data;
      el('status').textContent = `Reserved until ${new Date(hold.expiresAt).toLocaleTimeString()}.`;
    } else if (data.orderId) {
      hold = undefined;
      cart.clear();
      el('order-id').value = data.orderId;
      el('status').textContent = data.status === 'PAYMENT_UNKNOWN' ? 'Payment pending. Tracking the existing order.' : data.status.replaceAll('_', ' ');
      void track(data.orderId);
    } else {
      if (['RESERVATION_EXPIRED', 'RESERVATION_UNAVAILABLE'].includes(data.code)) hold = undefined;
      el('status').textContent = (data.code || 'Request rejected').replaceAll('_', ' ');
    }
  } catch {
    el('status').textContent = 'No definitive response. Retry the same operation to reuse its request key.';
  } finally {
    busy = false;
    void refresh();
  }
}

const saved = sessionStorage.getItem('atomicstock-pending');
if (saved) {
  try {
    const state = JSON.parse(saved);
    pending = state.pending;
    hold = state.hold;
    for (const [id, line] of state.cart) cart.set(id, line);
    el('status').textContent = 'An earlier request is unresolved. Retry it to recover its result.';
  } catch { sessionStorage.removeItem('atomicstock-pending'); }
}
el('search').oninput = render;
el('refresh').onclick = refresh;
el('reserve').onclick = () => submit('reservations');
el('checkout').onclick = () => submit('checkout');
el('reset').onclick = () => {
  hold = undefined;
  cart.clear();
  el('status').textContent = 'The previous hold will expire automatically.';
  void refresh();
};
el('lookup').onsubmit = (event) => {
  event.preventDefault();
  void track(el('order-id').value.trim());
};
void refresh();
