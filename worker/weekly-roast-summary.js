import { HttpError } from './auth.js';
import { addDays, dashboardWeek } from './metrics.js';

const cropster = 'https://c-sar.cropster.com/apps/roast/production-report/';
const mass = new Intl.NumberFormat('en-AU', {maximumFractionDigits:3});
const money = new Intl.NumberFormat('en-AU', {minimumFractionDigits:2, maximumFractionDigits:2});
const dateLabel = new Intl.DateTimeFormat('en-AU', {timeZone:'UTC', day:'numeric', month:'long', year:'numeric'});
const amount = (value, max) => Number.isFinite(value) && value >= 0 && value <= max;

export const weeklyRoastSummaryTool = {
  name:'read_last_week_roast_email',
  description:'Read the verified Marrickville Cropster totals for the previous full Monday–Sunday Sydney week and the corresponding Monday email. Owner only.',
  inputSchema:{type:'object', properties:{}, additionalProperties:false},
  annotations:{readOnlyHint:true, destructiveHint:false, idempotentHint:true, openWorldHint:false},
};

function previousWeek(now) {
  const monday = dashboardWeek(undefined, now).start;
  return {weekStart:addDays(monday, -7), weekEnd:addDays(monday, -1)};
}

function summaryRow(db, weekStart) {
  return db.prepare('SELECT roasted_kg, green_kg, green_value, recorded_at FROM dashboard_weekly_roast_summaries WHERE week_start=?')
    .bind(weekStart).first();
}

export async function needsWeeklyRoastSummary(db, now) {
  return !await summaryRow(db, previousWeek(now).weekStart);
}

export async function saveWeeklyRoastSummary(db, reading, {claimedAt, now}) {
  const {weekStart, weekEnd} = previousWeek(now);
  const at = Date.parse(reading?.observedAt);
  if (reading?.weekStart !== weekStart || reading.periodEnd !== weekEnd || reading.location !== 'Marrickville' ||
      !Number.isFinite(at) || at < claimedAt || at > now.getTime() + 2 * 60_000 ||
      !amount(reading.roastedKg, 1_000_000) || !amount(reading.greenKg, 1_000_000) ||
      !amount(reading.greenValue, 100_000_000)) {
    throw new HttpError('A verified full-week Marrickville production reading is required.');
  }
  await db.prepare(`INSERT INTO dashboard_weekly_roast_summaries (week_start,roasted_kg,green_kg,green_value,recorded_at)
    VALUES (?,?,?,?,?) ON CONFLICT(week_start) DO UPDATE SET roasted_kg=excluded.roasted_kg,green_kg=excluded.green_kg,
    green_value=excluded.green_value,recorded_at=excluded.recorded_at
    WHERE excluded.recorded_at>dashboard_weekly_roast_summaries.recorded_at`)
    .bind(weekStart,reading.roastedKg,reading.greenKg,reading.greenValue,at).run();
}

export async function readWeeklyRoastSummary(db, now) {
  const {weekStart, weekEnd} = previousWeek(now);
  const reading = await summaryRow(db, weekStart);
  if (!reading) return {status:'awaiting-data', weekStart, weekEnd};
  const {roasted_kg:roastedKg, green_kg:greenKg, green_value:greenValue, recorded_at:recordedAt} = reading;
  const query = new URLSearchParams({dateFrom:weekStart, dateTo:weekEnd, locations:'lK0G1'});
  const label = date => dateLabel.format(new Date(date + 'T12:00:00Z'));
  const links = {roasted:cropster + 'profile-group?' + query, green:cropster + 'inventory?' + query};
  const body = [
    'Hi team,', '',
    `Here are the Marrickville production totals for ${label(weekStart)} to ${label(weekEnd)}.`, '',
    `Coffee roasted: ${mass.format(roastedKg)} kg`,
    `Green coffee consumed: ${mass.format(greenKg)} kg`,
    `Value of green coffee consumed: A$${money.format(greenValue)}`, '',
    'Cropster roasted output: ' + links.roasted,
    'Cropster green coffee usage and cost: ' + links.green,
  ].join('\n');
  return {status:'ready', weekStart, weekEnd, roastedKg, greenKg, greenValue, asOf:new Date(recordedAt).toISOString(),
    email:{to:'roaster@blackmarketroasters.com.au', subject:`Marrickville roast report | ${weekStart} to ${weekEnd}`, body}};
}
