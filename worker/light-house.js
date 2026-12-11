import { addDays, fetchSourceJson, isoTimestamp, mondayOf, SOURCE_ORIGINS, sydneyDate } from "./metrics.js";

const hour = 3_600_000;
const localOffset = new Intl.DateTimeFormat("en-AU", { timeZone:"Australia/Sydney", timeZoneName:"longOffset" });
const fulfilledStatuses = new Set(["placed", "confirmed", "shipped", "fulfilled", "delivered", "completed"]);
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const packagedBundleKg = new Map([["LIBLOYAL", 2.5], ["RHYTHMLOYAL", 2.5]]);
const excluded = /\b(?:coffee cards?|loyalty cards?|retail bags?|coffee concentrate)\b/i;
const blendNames = ["Liberty", "Rhythm", "Summit", "Sparkle"];
const compact = text => typeof text === "string" ? text.trim().replace(/\s+/g, " ").slice(0, 160) : "";
const kg = amount => Math.round(amount * 1000) / 1000;

function sydneyTime(day, clock) {
  const dayOffset = localOffset.formatToParts(new Date(day + "T00:00:00Z")).find(part => part.type === "timeZoneName").value;
  return Date.parse(day + "T" + clock + ":00" + dayOffset.slice(3));
}

export function lightHouseWindow(now, historicalMonday = null) {
  // Friday 06:00 to Wednesday 00:00. The previous reading remains visible
  // until the new cycle opens. Both boundary days avoid the Sunday DST change.
  const lastFriday = addDays(mondayOf(sydneyDate(now)), 4);
  const openedOn = historicalMonday ? addDays(historicalMonday, -3) :
    now.getTime() >= sydneyTime(lastFriday, "06:00") ? lastFriday : addDays(lastFriday, -7);
  const endsOn = addDays(openedOn, 4);
  return {
    openedOn, endsOn,
    start: sydneyTime(openedOn, "06:00"),
    end: sydneyTime(addDays(endsOn, 1), "00:00"),
  };
}

function isConfirmed(order) {
  return fulfilledStatuses.has(compact(order.orderStatus).toLowerCase()) && !order.cancelled && !order.cancelledAt;
}

function coffeeName(name) {
  if (/\bdecaf\b/i.test(name)) return { name:"Colombia Decaf", group:"origin" };
  if (/\bOH!?(?:\s+BLEND\b|\s*\|)/i.test(name)) return { name:"OH", group:"blend" };
  const blend = blendNames.find(item => new RegExp("\\b" + item + "\\b", "i").test(name));
  if (blend) return { name:blend, group:"blend" };
  const parts = name.split("|").map(compact);
  if (parts.length >= 3 && /^bright roast$/i.test(parts[1])) return { name:parts[2], group:"origin" };
  if (parts.length >= 3 && /^(?:brazil|colombia|ethiopia|honduras|indonesia|kenya|peru|png|rwanda|tanzania|uganda)$/i.test(parts[1])) {
    const country = parts[1].toLowerCase().replace(/^./, letter => letter.toUpperCase());
    return { name:country + " · " + parts[2], group:"origin" };
  }
  if (/\bsingle origin\b/i.test(name)) {
    const origin = compact(name.replace(/\b\d+(?:\.\d+)?\s*(?:kg|g)\b/i, "").replace(/\bsingle origin\b/i, "").replace(/^\s*&?\s*-\s*/, ""));
    return { name:origin || "Single origin", group:"origin" };
  }
  return null;
}

function packKg(label) {
  const explicit = /(?:(\d+)\s*[x×]\s*)?\b(\d+(?:\.\d+)?)\s*(kg|g)\b/i.exec(label);
  if (!explicit) return null;
  const value = Number(explicit[2]) * (explicit[1] ? Number(explicit[1]) : 1);
  return value > 0 ? value / (explicit[3].toLowerCase() === "g" ? 1000 : 1) : null;
}

function coffeeCatalog(products) {
  const entries = new Map();
  for (const product of products) {
    const base = { name:compact(product.name), categories:Array.isArray(product.categoryNames) ? product.categoryNames : [] };
    entries.set(product.id, base);
    if (product.SKU) entries.set(product.SKU, base);
    for (const variant of Array.isArray(product.variants) ? product.variants : []) {
      const entry = { ...base, name:compact(variant.name) || base.name };
      if (variant.id) entries.set(variant.id, entry);
      if (variant.SKU) entries.set(variant.SKU, entry);
    }
  }
  return entries;
}

export function summarizeCoffeeOrders(orders, products) {
  const catalog = coffeeCatalog(products);
  const grouped = new Map();
  let reviewCount = 0;
  for (const order of orders) {
    if (!Array.isArray(order.lineItems) || order.lineItems.length !== order.lineCount) {
      throw new Error("Ordermentum returned incomplete order lines.");
    }
    for (const line of order.lineItems) {
      const listing = catalog.get(line.variantId) || catalog.get(line.SKU) || catalog.get(line.productId);
      const label = compact(line.name);
      const listed = listing?.name || "";
      if (excluded.test(label) || excluded.test(listed)) continue;
      if (listing && !listing.categories.some(category => ["Coffee", "Single Origin"].includes(category))) continue;
      const coffee = coffeeName(label) || coffeeName(listed);
      const quantity = typeof line.quantity === "number" || typeof line.quantity === "string" && line.quantity.trim() ?
        Number(line.quantity) : NaN;
      const perPack = packagedBundleKg.get(compact(line.SKU).toUpperCase()) ?? packKg(label) ?? packKg(listed);
      if (!(coffee && Number.isFinite(quantity) && quantity >= 0 && perPack > 0)) {
        reviewCount++;
        continue;
      }
      if (!quantity) continue;
      const key = coffee.group + ":" + coffee.name.toLowerCase();
      const existing = grouped.get(key);
      if (existing) existing.kg += quantity * perPack;
      else grouped.set(key, { ...coffee, kg:quantity * perPack });
    }
  }
  const rows = [...grouped.values()].map(coffee => ({ ...coffee, kg:kg(coffee.kg) }))
    .sort((a, b) => b.kg - a.kg || a.name.localeCompare(b.name));
  const total = name => rows.find(row => row.name === name && row.group === "blend")?.kg ?? 0;
  return { libertyKg:total("Liberty"), rhythmKg:total("Rhythm"),
    coffeeKg:kg(rows.reduce((sum, row) => sum + row.kg, 0)), rows, reviewCount };
}

function summarizeOrderClients(orders) {
  const venues = new Map();
  for (const order of orders) {
    const name = compact(order.retailerName);
    const retailerId = compact(order.retailerId);
    const key = retailerId ? "id:" + retailerId : "name:" + name.toLowerCase();
    const client = venues.get(key) ?? { name:"", orderCount:0 };
    if (name && !client.name) client.name = name;
    client.orderCount++;
    venues.set(key, client);
  }
  const clients = [];
  let unnamedOrderCount = 0;
  for (const client of venues.values()) {
    if (client.name) clients.push(client);
    else unnamedOrderCount += client.orderCount;
  }
  clients.sort((a, b) => a.name.localeCompare(b.name, "en-AU"));
  return { orderCount:orders.length, clients, unnamedOrderCount };
}

async function list(path, filters, env, fetcher) {
  const result = [];
  let totalPages;
  let totalResults;
  for (let pageNo = 1; totalPages === undefined || pageNo <= totalPages; pageNo++) {
    const url = new URL(path, SOURCE_ORIGINS.ordermentum);
    url.search = new URLSearchParams({ supplierId:env.ORDERMENTUM_SUPPLIER_ID, pageSize:"100", pageNo, ...filters }).toString();
    // The shared adapter sends a GET, does not follow redirects, and never logs the key.
    const page = await fetchSourceJson(url.href, { "x-api-key":env.ORDERMENTUM_API_KEY }, fetcher);
    const meta = page.meta;
    if (!Array.isArray(page.data) || meta?.pageNo !== pageNo || !Number.isSafeInteger(meta.totalResults) || meta.totalResults < 0 ||
      !Number.isSafeInteger(meta.totalPages) || meta.totalPages < 0 || meta.totalPages > 30 ||
      (totalPages !== undefined && (totalPages !== meta.totalPages || totalResults !== meta.totalResults))) {
      throw new Error("Ordermentum pagination was incomplete.");
    }
    totalPages = meta.totalPages;
    totalResults = meta.totalResults;
    result.push(...page.data);
  }
  const ids = new Set(result.map(item => item?.id));
  if (result.length !== totalResults || ids.size !== result.length || ids.has(undefined)) throw new Error("Ordermentum rows could not be reconciled.");
  return result;
}

async function fetchReading(window, now, env, fetcher) {
  const through = Math.min(now.getTime(), window.end - 1);
  const orders = await list("/v2/orders", {
    "createdAt[gte]":new Date(window.start).toISOString(),
    "createdAt[lte]":new Date(through).toISOString(),
    includeLines:"true",
  }, env, fetcher);
  const confirmed = orders.filter(order => {
    const createdAt = Date.parse(isoTimestamp(order.createdAt) || "");
    if (order.supplierId !== env.ORDERMENTUM_SUPPLIER_ID || !Number.isFinite(createdAt) || !compact(order.orderStatus)) {
      throw new Error("Ordermentum returned an unverified order.");
    }
    return createdAt >= window.start && createdAt <= through && isConfirmed(order);
  });
  const products = confirmed.length ? await list("/v2/products", {}, env, fetcher) : [];
  if (products.some(product => product.supplierId !== env.ORDERMENTUM_SUPPLIER_ID)) throw new Error("Ordermentum returned an unverified product.");
  return { ...summarizeCoffeeOrders(confirmed, products), ...summarizeOrderClients(confirmed) };
}

function metric(window, status, note, snapshot = null) {
  return {
    openedOn:window.openedOn, endsOn:window.endsOn,
    asOf:snapshot ? new Date(snapshot.captured_at).toISOString() : null,
    status, note, libertyKg:null, rhythmKg:null, coffeeKg:null, rows:[], reviewCount:0,
    orderCount:null, clients:[], unnamedOrderCount:0,
    ...(snapshot ? JSON.parse(snapshot.payload_json) : {}),
  };
}

export async function readLightHouse({ env, now = new Date(), historicalMonday = null, fetcher = fetch, fresh = false }) {
  const window = lightHouseWindow(now, historicalMonday);
  const configured = env.ORDERMENTUM_API_KEY && uuid.test(env.ORDERMENTUM_SUPPLIER_ID || "");
  if (!configured) return metric(window, "not-connected", "Ordermentum is awaiting a connection.");
  const time = now.getTime();
  const closed = time >= window.end;
  const db = env.DB;
  const read = () => db.prepare("SELECT captured_at, payload_json FROM dashboard_light_house_readings WHERE opened_on=?")
    .bind(window.openedOn).first();
  let row;
  try {
    row = await read();
    if (historicalMonday && !row?.payload_json) return metric(window, "unavailable", "No saved Ordermentum reading for this window.");
    let target = closed ? window.end : fresh ? time : Math.floor(time / hour) * hour;
    if (!closed && !historicalMonday && row?.captured_at >= target && JSON.parse(row.payload_json).orderCount == null) {
      // A saved reading from before client counts were collected can refresh this hour.
      target = row.captured_at + 1;
    }
    if (!historicalMonday && !(row?.captured_at >= target)) {
      const reserved = await db.prepare(`INSERT INTO dashboard_light_house_readings (opened_on, attempted_at) VALUES (?, ?)
        ON CONFLICT(opened_on) DO UPDATE SET attempted_at=excluded.attempted_at
        WHERE attempted_at <= ? AND (captured_at IS NULL OR captured_at < ?) RETURNING opened_on`)
        .bind(window.openedOn, time, time - 90_000, target).first();
      if (reserved) {
        const payload = JSON.stringify(await fetchReading(window, now, env, fetcher));
        await db.prepare(`UPDATE dashboard_light_house_readings SET captured_at=?, payload_json=?
          WHERE opened_on=? AND attempted_at=?`).bind(time, payload, window.openedOn, time).run();
        row = await read();
      }
    }
    if (!row?.payload_json) return metric(window, "unavailable", "Waiting for an Ordermentum reading.");
    if (closed && row.captured_at >= window.end) return metric(window, "archive", "Order window closed.", row);
    if (historicalMonday || closed || time - row.captured_at >= hour + 10 * 60_000) {
      return metric(window, "stale", closed ? "Showing the last saved reading. The closing check is pending." : "Showing the last saved Ordermentum reading.", row);
    }
    return metric(window, "live", "", row);
  } catch {
    return row?.payload_json ? metric(window, "stale", "Ordermentum refresh failed. Showing the last saved reading.", row) :
      metric(window, "unavailable", "Ordermentum could not be read. The next refresh will retry.");
  }
}
