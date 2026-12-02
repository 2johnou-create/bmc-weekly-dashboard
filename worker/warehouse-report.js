import { collectWeeklyReport } from "./weekly-report.js";
import { fetchSourceJson, mapPacking, SOURCE_ORIGINS, sydneyDate } from "./metrics.js";
import { labReport, readRoasteryLab, mergeGreenCoverage } from "./roastery-lab.js";
import { readCoffeeC } from "./coffee-c.js";
import { PURCHASE_SOURCE_URL, PURCHASE_SHEET, readPurchases } from "./purchases.js";
import { readWeeklyNote } from "./weekly-note.js";
import { readWarehouseWeather } from "./weather.js";
import { deriveJohnStatus } from "./john-status.js";
import { sourceSyncSummary } from "./source-sync.js";

function settled(result, fallback) {
  return result.status === "fulfilled" ? result.value : fallback;
}

function labUnavailable(now) {
  return {
    ...labReport({}, sydneyDate(now)),
    settings: { releases: [], qa: "", revision: null, updatedAt: null, status: "unavailable" },
    source: { status: "unavailable", asOf: null, note: "Roastery Lab reports and notes could not be loaded. Try refreshing." },
  };
}

async function readPacking(weekStart, stockroomCookie, fetcher) {
  const source = await fetchSourceJson(`${SOURCE_ORIGINS.stockroom}/api/coffee/packing-timer?week=${weekStart}`, {
    Cookie: stockroomCookie,
    Origin: SOURCE_ORIGINS.stockroom,
  }, fetcher);
  return mapPacking(source, weekStart);
}

export async function collectWarehouse({ env = {}, stockroomCookie, now = new Date(), fetcher = fetch, fresh = false, sourceSyncJob = null, cropsterResult = null, syncWebsite = true }) {
  // The weekly report verifies Stockroom access before any supplemental source is read.
  let planningRead;
  const planningSource = () => planningRead ||= readPurchases({ now, fetcher, fresh, env });
  const weekly = await collectWeeklyReport({ env, stockroomCookie, now, fetcher, fresh, sourceSyncJob, cropsterResult, planningSource, syncWebsite });
  const weekStart = weekly.week.start;
  const [lab, coffeeC, purchases, packing, notes, weather] = await Promise.allSettled([
    readRoasteryLab(env.DB, now),
    readCoffeeC({ now, fetcher, fresh }),
    planningSource(),
    readPacking(weekStart, stockroomCookie, fetcher),
    readWeeklyNote(env.DB, weekStart),
    readWarehouseWeather({ now, fetcher, fresh }),
  ]);
  const labData = settled(lab, labUnavailable(now));
  const purchaseData = settled(purchases, {
    status: "unavailable", events: [], asOf: null, sheetName: PURCHASE_SHEET, sourceUrl: PURCHASE_SOURCE_URL,
    note: "The ORDER PLAN purchase calendar could not be loaded. Try refreshing.",
  });

  const report = {
    weekly,
    john: deriveJohnStatus(weekly),
    lab: {
      ...labData,
      consumption: { ...labData.consumption, coverage: mergeGreenCoverage(labData.consumption, labData.prices, purchaseData.contracts, sydneyDate(now)) },
      coffeeC: settled(coffeeC, {
        status: "unavailable", price: null, currency: "USD", unit: "US¢/lb", asOf: null,
        contract: null, delayMinutes: 15, marketStatus: "unknown", change: null, changePercent: null,
        sourceUrl: "https://www.ice.com/products/15/Coffee-C-Futures/data", note: "The delayed ICE Coffee C quote could not be loaded. Try refreshing.",
      }),
      purchases: purchaseData,
    },
    packing: settled(packing, {
      status: "unavailable", source: "stockroom", asOf: null, kgPerHour: null, kgPerDay: null,
      packedKg: null, timedCoveragePercent: null, note: "Stockroom packing performance could not be loaded for this week. Try refreshing.",
    }),
    notes: settled(notes, {
      weekStart, lines: [], revision: null, updatedAt: null, status: "unavailable",
      note: "The weekly note could not be loaded. Try refreshing.",
    }),
    weather: settled(weather, {
      status: "unavailable", temperatureC: null, time: null, asOf: null,
      location: "Marrickville", sourceUrl: "https://api.met.no/", licenseUrl: "https://api.met.no/doc/License",
      note: "The Marrickville outdoor forecast could not be loaded. Try refreshing.",
    }),
    generatedAt: now.toISOString(),
  };
  report.sourceSync = sourceSyncSummary(report);
  report.weekly.sourceSync = report.sourceSync;
  return report;
}
