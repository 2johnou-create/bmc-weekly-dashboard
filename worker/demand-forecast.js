// These functions also run in the Roastery Lab browser script.
export const maxDemandIncrease = 1000;
export const maxAverageKg = 1_000_000;

export function monthlyDemandChange(month, changes) {
  const value = changes[month];
  return Number.isFinite(value) && value >= -100 && value <= maxDemandIncrease ? value : 0;
}

export function poolDemandRates(pool, averages, baseline) {
  const observed = pool.projectionInputs?.monthlyKg ?? pool.avgMonthlyKg;
  const shares = pool.forecastUse ?? [];
  if (!shares.length) return Array.isArray(pool.usedFor) && !pool.usedFor.some(name => Object.hasOwn(baseline, name))
    ? { plannedKg: 0, otherKg: observed } : { plannedKg: observed, otherKg: 0 };

  let linkedKg = 0;
  let plannedKg = 0;
  for (const { name, monthlyGreenKg } of shares) {
    const reference = baseline[name];
    const replacement = averages[name];
    const factor = reference > 0 && Number.isFinite(replacement) ? replacement / reference : 1;
    plannedKg += monthlyGreenKg * factor;
    linkedKg += monthlyGreenKg;
  }
  return { plannedKg, otherKg: Math.max(0, observed - linkedKg) };
}

export function adjustedRunoutMonth(pool, currentMonth, changes, averages = {}, baseline = {}) {
  const defaultMonth = pool?.depletionMonth;
  if (!defaultMonth) return null;
  if (Object.keys(changes).length === 0 && Object.keys(averages).length === 0) return defaultMonth;
  if (typeof pool.asOf !== "string" || typeof currentMonth !== "string") return defaultMonth;
  const monthIndex = value => Number(value.slice(0, 4)) * 12 + Number(value.slice(5, 7)) - 1;
  const start = monthIndex(pool.asOf);
  const current = monthIndex(currentMonth);
  const observed = pool.projectionInputs?.monthlyKg ?? pool.avgMonthlyKg;
  const stock = pool.projectionInputs?.quantityKg ?? pool.totalKg;
  if (!(observed > 0 && stock > 0) || ![start, current].every(Number.isFinite)) return defaultMonth;

  const year = Math.floor(start / 12);
  const days = new Date(Date.UTC(year, start % 12 + 1, 0)).getUTCDate();
  const captured = start + Number(pool.asOf.slice(8, 10)) / days;
  let cursor = Math.max(captured, current);
  let remaining = stock - (cursor - captured) * observed;
  if (remaining <= 0) return defaultMonth;

  const { plannedKg, otherKg } = poolDemandRates(pool, averages, baseline);
  const standardRate = plannedKg + otherKg;
  const finish = position => {
    const at = Math.max(start, Math.ceil(position - 1e-9) - 1);
    const finishYear = Math.floor(at / 12);
    return finishYear <= 9999 ? finishYear + '-' + String(at % 12 + 1).padStart(2, '0') : null;
  };
  for (const month of Object.keys(changes).filter(key => /^\d{4}-(0[1-9]|1[0-2])$/.test(key)).sort()) {
    const from = monthIndex(month);
    const applicable = Math.max(cursor, from);
    const change = monthlyDemandChange(month, changes);
    if (!change || applicable >= from + 1) continue;
    const between = (applicable - cursor) * standardRate;
    if (standardRate > 0 && remaining <= between) return finish(cursor + remaining / standardRate);
    remaining -= between;
    const rate = plannedKg * (1 + change / 100) + otherKg;
    const inMonth = (from + 1 - applicable) * rate;
    if (rate > 0 && remaining <= inMonth) return finish(applicable + remaining / rate);
    remaining -= inMonth;
    cursor = from + 1;
  }
  return standardRate > 0 ? finish(cursor + remaining / standardRate) : null;
}
