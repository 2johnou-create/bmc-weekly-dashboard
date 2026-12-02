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
