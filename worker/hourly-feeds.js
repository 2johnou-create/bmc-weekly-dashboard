import { readCoffeeC } from './coffee-c.js';
import { readWeeklyDemand } from './demand.js';
import { readExpenses } from './expenses.js';
import { readLightHouse } from './light-house.js';
import { addDays, dashboardWeek, fetchSourceJson, mapNonCoffee, SOURCE_ORIGINS } from './metrics.js';
import { readOnlineOrders } from './online-orders.js';
import { readPurchases } from './purchases.js';
import { sourceSyncSummary } from './source-sync.js';
import { readWarehouseWeather } from './weather.js';
import { readDispatchStatus, weeklyDemandComparison } from './weekly-report.js';

const hour = 60 * 60_000;
const retry = 10 * 60_000;
const backgroundSourceIds = new Set(['demand', 'dispatch', 'expenses', 'planning', 'coffee-c', 'weather', 'light-house']);
const emptyFeed = (id, label, status, note) => ({id, label, status, asOf:null, note});

async function readBackgroundStock(env, fetcher) {
  const token = env.DASHBOARD_STOCK_READ_TOKEN;
  if (!token) return emptyFeed('stocktake', 'Stock Take inventory', 'not-connected', 'Stock Take opens live for signed-in staff. Its background feed is not connected.');
  try {
    const input = await fetchSourceJson(SOURCE_ORIGINS.stockroom + '/api/integrations/dashboard/stock', {Authorization:'Bearer ' + token}, fetcher);
    if (input.sourceSystem !== 'bmc-stockroom' || input.schemaVersion !== '1.0') throw new Error();
    const stock = mapNonCoffee(input);
    return {id:'stocktake', label:'Stock Take inventory', status:stock.status === 'live' ? 'updated' : 'partial', asOf:stock.asOf, note:stock.note};
  } catch {
    return emptyFeed('stocktake', 'Stock Take inventory', 'failed', 'The Stock Take background feed could not be read.');
  }
}

async function collectFeeds(env, week, now, fetcher) {
  const options = {now, fetcher, fresh:true};
  const demandOptions = {DB:env.DB, fetch:fetcher, now:() => now.getTime(), fresh:true};
  const results = await Promise.allSettled([
    readWeeklyDemand(week.start, demandOptions),
    readWeeklyDemand(addDays(week.start, -7), demandOptions),
    readExpenses({db:env.DB, env, week, persist:true, ...options}),
    readPurchases({...options, env}),
    readCoffeeC(options),
    readDispatchStatus({weekStart:week.start, env, now, fetcher}),
    readBackgroundStock(env, fetcher),
    readOnlineOrders(week.start, {fetch:fetcher, now:() => now.getTime(), fresh:true}),
    readWarehouseWeather(options),
    readLightHouse({env, now, fetcher}),
  ]);
  const [demand, prior, expenses, purchases, coffeeC, dispatch, stock, online, weather, lightHouse] = results.map(result => result.status === 'fulfilled' ? result.value : null);
  const summary = sourceSyncSummary({weekly:{generatedAt:now.toISOString(), metrics:{
    demand:weeklyDemandComparison(demand, prior), expenses, wholesale:dispatch?.wholesale, lightHouse,
  }}, lab:{purchases, coffeeC}, weather:weather ?? {status:'unavailable', asOf:null}});
  const sources = summary.sources.filter(source => backgroundSourceIds.has(source.id));
  sources.push(stock ?? emptyFeed('stocktake', 'Stock Take inventory', 'failed', 'Stock Take could not be checked.'));
  sources.push({id:'online', label:'Online orders', asOf:online?.asOf ?? null,
    status:online?.status === 'live' ? 'updated' : online?.status === 'partial' ? 'partial' :
      /No orders (?:dated in|file for) this week yet/.test(online?.note ?? '') ? 'awaiting-data' : 'failed',
    note:online?.note ?? 'Online orders could not be checked.'});
  return sources;
}

export async function readHourlyFeedCheck(db, weekStart) {
  const row = await db.prepare(`SELECT source_status_json FROM dashboard_source_sync_log
    WHERE week_start=? AND id LIKE 'hourly-feeds:%' AND json_extract(source_status_json, '$.jobStatus')='complete'
    ORDER BY checked_at DESC LIMIT 1`).bind(weekStart).first();
  return row ? JSON.parse(row.source_status_json) : null;
}

export async function syncHourlyFeeds(env, {now = new Date(), fetcher = fetch, collect = collectFeeds} = {}) {
  const time = now.getTime();
  const week = dashboardWeek(undefined, now);
  const id = 'hourly-feeds:' + Math.floor(time / hour);
  const running = JSON.stringify({jobStatus:'running', sources:[]});
  // Sites and Actions can wake in the same hour. Only one reads the feeds.
  // A failure or interrupted request remains eligible for a retry.
  const row = await env.DB.prepare(`INSERT INTO dashboard_source_sync_log (id,week_start,checked_at,status,source_status_json)
    VALUES (?, ?, ?, 'partial', ?) ON CONFLICT(id) DO UPDATE SET checked_at=excluded.checked_at, source_status_json=excluded.source_status_json
    WHERE dashboard_source_sync_log.checked_at <= ? AND (
      json_extract(dashboard_source_sync_log.source_status_json,'$.jobStatus')='running' OR
      EXISTS (SELECT 1 FROM json_each(dashboard_source_sync_log.source_status_json,'$.sources') WHERE json_extract(value,'$.status')='failed')
    ) RETURNING id`).bind(id, week.start, time, running, time - retry).first();
  if (!row) return null;
  const sources = await collect(env, week, now, fetcher);
  const summary = {jobStatus:'complete', checkedAt:now.toISOString(), sources,
    status:sources.some(source => source.status === 'failed') ? 'partial' : 'complete'};
  await env.DB.prepare(`UPDATE dashboard_source_sync_log SET status=?, source_status_json=? WHERE id=? AND checked_at=?`)
    .bind(summary.status,JSON.stringify(summary),id,time).run();
  return summary;
}
