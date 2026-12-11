import assert from "node:assert/strict";
import test from "node:test";
import { localDatabase } from "../scripts/local-db.mjs";
import { lightHouseWindow, readLightHouse, summarizeCoffeeOrders } from "../worker/light-house.js";

const supplierId = "11111111-1111-4111-8111-111111111111";
const order = (id, date, orderStatus, lineItems = [], values = {}) => ({
  id, supplierId, createdAt:date, orderStatus, lineItems, lineCount:lineItems.length, ...values,
});
const line = (SKU, name, quantity) => ({ SKU, name, quantity, weight:1 });
const product = (SKU, name, category) => ({ id:SKU, supplierId, SKU, name, categoryNames:[category], weight:1 });
const liberty = product("LIB250", "250g | Liberty Blend", "Coffee");
const rhythm = product("RHYTHM1", "1kg | Rhythm Blend", "Coffee");
const box = product("LIBLOYAL", "Liberty 250g Retail Loyalty Buy 9 Get 1 Free", "Coffee");

test("the Sydney cycle opens Friday at 6 am, closes Tuesday at midnight and spans the DST transition correctly", () => {
  const before = lightHouseWindow(new Date("2026-12-10T18:59:59.999Z"));
  const open = lightHouseWindow(new Date("2026-12-10T19:00:00.000Z"));
  assert.equal(before.openedOn, "2026-12-04");
  assert.equal(open.openedOn, "2026-12-11");
  assert.equal(open.endsOn, "2026-12-15");
  assert.equal(new Date(open.end).toISOString(), "2026-12-15T13:00:00.000Z");
  assert.equal(lightHouseWindow(new Date("2026-12-17T18:59:59.999Z")).openedOn, "2026-12-11");
  const dst = lightHouseWindow(new Date("2026-10-02T02:00:00Z"));
  assert.equal(new Date(dst.start).toISOString(), "2026-10-01T20:00:00.000Z");
  assert.equal(new Date(dst.end).toISOString(), "2026-10-06T13:00:00.000Z");
  assert.equal(lightHouseWindow(new Date("2026-12-11T02:00:00Z"), "2026-11-30").openedOn, "2026-11-27");
});

test("coffee quantities use net pack names and recognized bundles, keeping packaging and liquid concentrate out", () => {
  const products = [liberty, rhythm, box,
    product("PERU250", "250g | Peru | Mestiza | Washed", "Single Origin"),
    product("DEC1", "1kg | Decaf | Colombia Tumbaga", "Coffee"),
    product("CARDS", "Liberty Coffee Cards", "Coffee"),
    product("CHAI", "1kg Chai", "Drinking Powders"),
    product("BOOM", "BOOM Coffee Concentrate 2L", "Coffee"),
    product("UNKNOWN", "Coffee Tasting Set", "Coffee")];
  const items = [
    line("LIB250", liberty.name, 3), line("RHYTHM1", rhythm.name, 4), line("LIBLOYAL", box.name, 2),
    ...products.slice(3).map(item => line(item.SKU, item.name, 1)),
  ];
  const result = summarizeCoffeeOrders([order("mixed", "", "Placed", items)], products);
  assert.equal(result.libertyKg, 5.75);
  assert.equal(result.rhythmKg, 4);
  assert.equal(result.coffeeKg, 11);
  assert.equal(result.reviewCount, 1);
  assert.deepEqual(result.rows.filter(item => item.group === "origin").map(item => item.name), ["Colombia Decaf", "Peru · Mestiza"]);
});

test("only GET reads are issued, cutoff is validated, and the closing snapshot is kept until the next Friday", async t => {
  const DB = localDatabase(":memory:");
  t.after(() => DB.close());
  const env = { DB, ORDERMENTUM_API_KEY:"test-only-key", ORDERMENTUM_SUPPLIER_ID:supplierId };
  const queued = [
    order("placed", "2026-12-10T19:00:00Z", "Placed", [line("LIB250", liberty.name, 3)], {
      status:"Unpaid", retailerName:"Zebra Café", retailerId:"fixture-venue-zebra", buyerEmail:"private@example.test",
    }),
    order("extra", "2026-12-10T23:00:00Z", "Placed", [], { retailerName:"  Zebra Café  ", retailerId:"fixture-venue-zebra" }),
    order("unnamed", "2026-12-10T23:30:00Z", "Placed"),
    order("pending", "2026-12-11T01:00:00Z", "Draft", [line("LIB250", liberty.name, 20)], { retailerName:"Draft Café" }),
    order("cancelled", "2026-12-11T01:00:00Z", "Placed", [line("RHYTHM1", rhythm.name, 12)], { cancelled:true, retailerName:"Cancelled Café" }),
    order("too early", "2026-12-10T18:59:59.999Z", "Placed", [line("RHYTHM1", rhythm.name, 10)]),
    order("late Tuesday", "2026-12-15T12:59:59.999Z", "Placed", [line("RHYTHM1", rhythm.name, 1)], { status:"Paid", retailerName:"Acacia Café" }),
    order("Wednesday", "2026-12-15T13:00:00Z", "Placed", [line("RHYTHM1", rhythm.name, 100)]),
  ];
  const calls = [];
  let fail = false;
  const fetcher = async (value, options) => {
    const url = new URL(value);
    calls.push(url);
    assert.equal(url.origin,"https://api.ordermentum.com");
    assert.equal(url.searchParams.get("supplierId"),supplierId);
    assert.equal(options.method ?? "GET", "GET");
    assert.equal(options.redirect, "manual");
    assert.equal(options.headers["x-api-key"], "test-only-key");
    if (fail) return Response.json({}, {status:503});
    const pageNo = Number(url.searchParams.get("pageNo"));
    const orders = url.pathname === "/v2/orders";
    if (orders) assert.equal(url.searchParams.get("includeLines"),"true");
    const data = orders ? queued.slice(pageNo === 1 ? 0 : 4, pageNo === 1 ? 4 : 8) : [liberty, rhythm];
    return Response.json({ data, meta:{pageNo, totalPages:orders ? 2 : 1, totalResults:orders ? queued.length : 2} });
  };
  const refresh = (time, options) => readLightHouse({env, fetcher, now:new Date(time), ...options});
  const first = await refresh("2026-12-11T00:00:00Z");
  assert.equal(first.libertyKg, .75);
  assert.equal(first.rhythmKg, 0);
  assert.equal(first.orderCount, 3);
  assert.deepEqual(first.clients, [{ name:"Zebra Café", orderCount:2 }]);
  assert.equal(first.unnamedOrderCount, 1);
  assert.doesNotMatch(JSON.stringify(first), /test-only-key|fixture-venue-zebra|private@example\.test|Draft Café|Cancelled Café/);
  assert.equal(calls.length,3);
  await refresh("2026-12-11T00:48:00Z");
  assert.equal(calls.length,3);
  fail = true;
  const stale = await refresh("2026-12-11T01:00:00Z");
  assert.equal(stale.status, "stale");
  assert.equal(stale.libertyKg, .75);
  assert.deepEqual(stale.clients, first.clients);
  fail = false;
  const final = await refresh("2026-12-15T13:04:00Z");
  assert.equal(final.rhythmKg, 1);
  assert.equal(final.status, "archive");
  assert.equal(final.orderCount, 4);
  assert.deepEqual(final.clients, [{ name:"Acacia Café", orderCount:1 }, { name:"Zebra Café", orderCount:2 }]);
  assert.equal(calls.at(-2).searchParams.get("createdAt[lte]"),"2026-12-15T12:59:59.999Z");
  const finishedCalls = calls.length;
  assert.deepEqual(await refresh("2026-12-17T02:00:00Z", {fresh:true}), final);
  assert.equal(calls.length,finishedCalls);
  const next = await refresh("2026-12-17T19:00:00Z");
  assert.equal(next.openedOn,"2026-12-18");
  assert.equal(next.coffeeKg,0);
  assert.equal(next.orderCount,0);
  assert.deepEqual(next.clients,[]);
  assert.equal(calls.length,finishedCalls+2);
});

test("a current cached reading from before client counts refreshes in the same hour", async t => {
  const DB = localDatabase(":memory:");
  t.after(() => DB.close());
  const captured = Date.parse("2026-12-11T00:05:00Z");
  const oldReading = { libertyKg:2, rhythmKg:3, coffeeKg:5, rows:[], reviewCount:0 };
  await DB.prepare("INSERT INTO dashboard_light_house_readings (opened_on, attempted_at, captured_at, payload_json) VALUES (?, ?, ?, ?)")
    .bind("2026-12-11", captured, captured, JSON.stringify(oldReading)).run();
  let requests = 0;
  const result = await readLightHouse({
    env:{ DB, ORDERMENTUM_API_KEY:"test-only-key", ORDERMENTUM_SUPPLIER_ID:supplierId },
    now:new Date("2026-12-11T00:08:00Z"),
    fetcher:async () => {
      requests++;
      return Response.json({ data:[], meta:{ pageNo:1, totalPages:0, totalResults:0 } });
    },
  });
  assert.equal(requests,1);
  assert.equal(result.orderCount,0);
  assert.deepEqual(result.clients,[]);
});
