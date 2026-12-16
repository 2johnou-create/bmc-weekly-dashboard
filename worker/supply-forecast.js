import { monthlyDemandChange, poolDemandRates } from "./demand-forecast.js";
import { shipmentWindow } from "./supplier-contracts.js";

export const listBeislerSidamo = {
  lotId: "PG-0165",
  profileGroupId: "7Kk0",
  openedOn: "2026-12-02",
  supplier: "List & Beisler",
};

const families = [
  ["bolaven", /laos.*bolaven/], ["tad-fane", /laos.*tad fane/],
  ["bom-dia", /bra(?:zil|sil).*bom dia/], ["agueda", /bra(?:zil|sil).*agueda/],
  ["santos", /\b(?:br|brazil|brasil) santos\b/], ["callao", /peru.*(?:callao|cajamarca)/],
  ["mestiza", /peru.*mestiza/], ["korofeigu", /png.*korofeigu/],
  ["la-flor", /honduras.*la flor/], ["el-paraiso", /honduras.*el paraiso/],
  ["el-paseo", /colombia.*el paseo/], ["supremo", /\b(?:co|colombia) supremo\b/],
  ["decaf", /\b(?:co|colombia)\b.*decaf/], ["sidamo", /(?:ethiopi|\bet\b).*sidamo/],
  ["adorsi", /ethiopi.*adorsi/], ["ap-1", /\b(?:id|indonesia)\b.*robusta.*ap[ -]1/],
  ["sitatunga", /uganda.*robusta/],
];
const identity = value => {
  const label = value.toLowerCase().replace(/[^a-z0-9 -]/g, " ");
  if (/\b(?:br|brazil|brasil)\b.*\bdecaf\b/.test(label)) return null;
  return families.find(([, pattern]) => pattern.test(label))?.[0];
};
const supplierAt = location => {
  if (/^(?:cofi[ -]?com|volcafe)(?:\s|$)/i.test(location)) return "Volcafe";
  if (/^iac(?:\s|$)/i.test(location)) return "IAC";
  if (/^list(?:\s*&\s*|[ -])beisler(?:\s|$)/i.test(location)) return listBeislerSidamo.supplier;
  return null;
};
const companyWarehouse = location => /^(?:marrickville|roastery|black market coffee|bmc)(?:\s|$)/i.test(location);
const dateInLot = name => shipmentWindow(name.match(/\(([^()]+)\)\s*$/)?.[1]);

export function addDatedSupply(pools, shipmentPlan, origins = []) {
  const records = (shipmentPlan?.records ?? []).filter(row => row.basis !== "Unassigned");
  const bookings = records.filter(row => row.basis);
  const balanceRecords = records.filter(row => !row.basis);
  const linked = new Map();
  const linkedNames = new Set();
  for (const pool of pools) {
    for (const lot of pool.lotRows) {
      linkedNames.add(lot.name.toLowerCase());
      const family = identity(lot.name);
      if (!family) continue;
      const owners = linked.get(family) ?? new Set();
      owners.add(pool.poolId);
      linked.set(family, owners);
    }
  }
  // Dated replacement lots can be received against a signed supplier contract
  // before anyone adds them to the current roast profiles.
  const replacements = origins.flatMap(origin => {
    const family = identity(origin.name), window = dateInLot(origin.name);
    if (!window || linked.get(family)?.size !== 1 || linkedNames.has(origin.name.toLowerCase())) return [];
    return (origin.locations ?? []).flatMap(location => {
      const supplier = supplierAt(location.name);
      return supplier && location.kg > 0 ? [{
        supplier, family, kg: location.kg, window, replacement: true, pricePerKg:origin.pricePerKg,
      }] : [];
    });
  });
  return pools.map(pool => {
    if (!pool.asOf || !Number.isFinite(pool.totalKg) || !(pool.projectionInputs?.monthlyKg > 0)) return pool;
    let warehouseKg = 0, listBeislerWarehouseKg = 0, undatedKg = 0;
    const supplierPositions = [], warehousePositions = [];
    for (const lot of pool.lotRows) for (const location of lot.locations) {
      if (companyWarehouse(location.name)) {
        warehouseKg += location.kg;
        if (lot.lotId === listBeislerSidamo.lotId) listBeislerWarehouseKg += location.kg;
        if (location.kg > 0) warehousePositions.push({ family:identity(lot.name), lotId:lot.lotId, pricePerKg:location.pricePerKg });
      } else if (location.kg > 0) supplierPositions.push({ supplier: supplierAt(location.name), family: identity(lot.name),
        kg:location.kg, window:dateInLot(lot.name), name:lot.name, lotId:lot.lotId, location:location.name, pricePerKg:location.pricePerKg });
    }

    const arrivals = [];
    const bookedPositions = new Set();
    const knownIds = new Set(records.map(row => row.id));
    const belongsToPool = family => family && linked.get(family)?.size === 1 && linked.get(family).has(pool.poolId);
    for (const row of bookings) {
      const family = identity(row.grade);
      if (!belongsToPool(family)) continue;
      const samePrice = position => Number.isFinite(position.pricePerKg) && Math.abs(position.pricePerKg - row.pricePerKg) < 0.005;
      const matchesBooking = position => position.family === family && (row.lotId ? position.lotId === row.lotId : samePrice(position));
      const possible = [...supplierPositions, ...replacements].filter(position => position.supplier === row.supplier && position.family === family);
      const atSupplier = possible.filter(matchesBooking);
      let remaining = row.kg;
      for (const position of atSupplier) {
        const bookedKg = Math.min(position.kg, remaining);
        if (bookedKg <= 0) continue;
        position.kg -= bookedKg;
        bookedPositions.add(position);
        remaining -= bookedKg;
        arrivals.push({ ...row, kg:bookedKg, source:"Confirmed contract and Cropster balance" });
      }
      // Before the booked window opens, a distinct confirmed booking can be
      // included even when the supplier has not created its Cropster lot yet.
      // When Cropster shows a matching receipt or the window has opened, count
      // current recorded balances only.
      const comparableWithoutPrice = possible.some(position => !Number.isFinite(position.pricePerKg) &&
        (!position.window || position.window.from <= row.through && row.from <= position.window.through));
      const warehouseReceipt = warehousePositions.some(matchesBooking) || origins.some(origin =>
        identity(origin.name) === family && !row.lotId && samePrice(origin) &&
        origin.locations?.some(location => companyWarehouse(location.name) && location.kg > 0));
      if (row.basis === "Future booking" && pool.asOf < row.from && !atSupplier.length &&
        !warehouseReceipt && !comparableWithoutPrice) {
        arrivals.push({ ...row, source:"Confirmed future contract" });
      }
    }
    for (const row of [...balanceRecords].sort((a, b) => a.from.localeCompare(b.from))) {
      const family = identity(row.grade);
      if (!belongsToPool(family)) continue;
      const positions = supplierPositions.filter(position => position.supplier === row.supplier && position.family === family);
      const sameWindow = position => position.window.from <= row.through && row.from <= position.window.through;
      const matching = [...positions.filter(position => position.window && sameWindow(position)),
        ...replacements.filter(position => position.supplier === row.supplier && position.family === family && sameWindow(position)),
        ...positions.filter(position => !position.window)].filter(position => !bookedPositions.has(position));
      let pendingKg = row.kg;
      for (const position of matching) {
        if (!(position.kg > 0 && pendingKg > 0)) continue;
        const kg = Math.min(position.kg, pendingKg);
        position.kg -= kg;
        pendingKg -= kg;
        // PG-0160's "JUN-27" suffix is the end of this verified IAC contract.
        const verifiedPngWindow = position.lotId === "PG-0160" && row.supplier === "IAC" && row.id === "2000692";
        const from = !verifiedPngWindow && position.window && position.window.from > row.from ? position.window.from : row.from;
        // The current balance is still on hand at the supplier. Its written
        // shipment window controls the start of availability, not expiry.
        arrivals.push({ ...row, kg, from, source: position.replacement ? "Supplier contract and dated Cropster replacement" : "Supplier contract" });
      }
      // A workbook-only lot is only added when its identity is already linked
      // and Cropster has no dated supplier position for it or matching receipt.
      if (!positions.length && !matching.length && !pool.lotRows.some(lot => identity(lot.name) === family && lot.locations.some(location => location.kg > 0))
        && row.through >= pool.asOf) arrivals.push({ ...row, source: "Supplier contract" });
    }
    for (const position of supplierPositions) {
      if (!(position.kg > 0)) continue;
      // A dated Cropster lot can supplement a missing supplier line, but an
      // already-matched contract cannot reappear through its residual balance.
      const exists = balanceRecords.some(row => row.supplier === position.supplier && identity(row.grade) === position.family &&
        position.window?.from <= row.through && row.from <= position.window?.through);
      if (position.window && !exists && !bookedPositions.has(position)) arrivals.push({
        ...position.window, kg:position.kg, grade:position.name, supplier:position.supplier ?? position.location, source:"Cropster lot window",
      });
      else if (position.lotId === listBeislerSidamo.lotId && position.supplier === listBeislerSidamo.supplier) {
        // The first recorded draw opened this contract. The rest is secured
        // at the supplier and still needs a call-off date.
        arrivals.push({ from:listBeislerSidamo.openedOn, through:listBeislerSidamo.openedOn, kg:position.kg,
          grade:position.name, supplier:position.supplier, source:"Cropster supplier balance", releasePending:true });
      }
      else undatedKg += position.kg;
    }
    for (const booking of pool.additionalBookings ?? []) {
      if (!(booking.kg > 0) || knownIds.has(booking.id)) continue;
      if (booking.date) arrivals.push({
        id:booking.id, supplier:"Cropster", grade:booking.lotId, kg:booking.kg, from:booking.date, through:booking.date, source:"Recorded availability date",
      });
      else undatedKg += booking.kg;
    }
    const combined = new Map();
    for (const arrival of arrivals) {
      const key = JSON.stringify([arrival.supplier, arrival.grade, arrival.from, arrival.through, arrival.source]);
      const previous = combined.get(key);
      combined.set(key, previous ? { ...previous, kg: previous.kg + arrival.kg } : arrival);
    }
    const warehouseLots = listBeislerWarehouseKg > 0
      ? [{ supplier:null, kg:warehouseKg - listBeislerWarehouseKg }, { supplier:listBeislerSidamo.supplier, kg:listBeislerWarehouseKg }] : null;
    return { ...pool, supply: { warehouseKg, undatedKg, arrivals:[...combined.values()].sort((a, b) => a.from.localeCompare(b.from)),
      ...(warehouseLots ? { warehouseLots } : {}) } };
  });
}

// Also runs in the browser so individual demand changes never move a booked
// shipment window. Demand is spread over the days of each calendar month.
export function projectDatedSupply(pool, monthChanges, averages, baseline, currentMonth, endMonth) {
  if (!pool?.supply || !pool.asOf || !endMonth || !(pool.projectionInputs?.monthlyKg > 0)) return null;
  const dayMs = 86_400_000;
  const stockDay = Date.parse(pool.asOf + "T00:00:00Z");
  const dayFrom = stockDay + dayMs;
  const end = new Date(endMonth + "-01T00:00:00Z");
  end.setUTCMonth(end.getUTCMonth() + 1);
  const earlyShipments = new Map(), lateShipments = new Map();
  const firstUsableDay = date => Math.max(dayFrom, Date.parse(date + "T00:00:00Z"));
  for (const arrival of pool.supply.arrivals) {
    const cofiCom = /^(?:cofi[ -]?com|conficom|volcafe)$/i.test(arrival.supplier);
    const earlyDay = firstUsableDay(arrival.from);
    const lateDay = cofiCom ? earlyDay : firstUsableDay(arrival.through);
    if (Number.isFinite(earlyDay)) {
      if (!earlyShipments.has(earlyDay)) earlyShipments.set(earlyDay, []);
      earlyShipments.get(earlyDay).push({ supplier: cofiCom ? "Cofi-Com" : arrival.supplier, kg: arrival.kg });
    }
    if (!arrival.releasePending && Number.isFinite(lateDay)) lateShipments.set(lateDay, (lateShipments.get(lateDay) ?? 0) + arrival.kg);
  }
  const balances = [pool.supply.warehouseKg, pool.supply.warehouseKg];
  // Draw down warehouse stock first, then released coffee in availability
  // order. A balance can serve several months after its window closes.
  const available = pool.supply.warehouseLots?.map(lot => ({ ...lot })) ?? [{ supplier:null, kg:pool.supply.warehouseKg }];
  let availableIndex = 0;
  const { plannedKg, otherKg } = poolDemandRates(pool, averages, baseline);
  const monthly = {};
  let month = "", rate = 0, period, sources;
  for (let at = dayFrom; at < end.getTime(); at += dayMs) {
    const date = new Date(at), label = date.toISOString().slice(0, 10), key = label.slice(0, 7);
    if (key !== month) {
      month = key;
      const days = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
      const expected = month >= currentMonth ? plannedKg * (1 + monthlyDemandChange(month, monthChanges) / 100) + otherKg : pool.projectionInputs.monthlyKg;
      rate = expected / days;
      period = monthly[key] = { demandKg:0, shortageKg:0, lateShortageKg:0, firstGap:null, lateFirstGap:null, earlyOpeningKg:balances[0],
        earlyClosingKg:0, lateClosingKg:0, earlyArrivalKg:0, lateArrivalKg:0, drawdown:[] };
      sources = new Map();
    }
    const shipments = earlyShipments.get(at) ?? [];
    available.push(...shipments);
    const earlyArrival = shipments.reduce((sum, shipment) => sum + shipment.kg, 0);
    const lateArrival = lateShipments.get(at) ?? 0;
    let toUse = rate;
    while (toUse > 1e-6 && availableIndex < available.length) {
      const stock = available[availableIndex];
      const used = Math.min(toUse, stock.kg);
      if (used > 0) {
        let row = sources.get(stock.supplier);
        if (!row) {
          row = { supplier:stock.supplier, kg:0 };
          sources.set(stock.supplier, row);
          period.drawdown.push(row);
        }
        row.kg += used;
        stock.kg -= used;
        toUse -= used;
      }
      if (stock.kg <= 1e-6) availableIndex++;
    }
    const early = balances[0] + earlyArrival - rate, late = balances[1] + lateArrival - rate;
    balances[0] = period.earlyClosingKg = Math.max(0, early);
    balances[1] = period.lateClosingKg = Math.max(0, late);
    if (early < -0.000001) { period.shortageKg -= early; period.firstGap ??= label; }
    if (late < -0.000001) { period.lateShortageKg -= late; period.lateFirstGap ??= label; }
    period.demandKg += rate;
    period.earlyArrivalKg += earlyArrival;
    period.lateArrivalKg += lateArrival;
  }
  return monthly;
}

export function calendarSupplyState(period, planState, historical) {
  if (!historical && period) {
    if (period.firstGap) return "booking";
    if (period.lateFirstGap) return "release";
    return "covered";
  }
  if (planState === "contracted") return historical ? "booked" : "planned";
  return historical ? "past" : "unknown";
}
