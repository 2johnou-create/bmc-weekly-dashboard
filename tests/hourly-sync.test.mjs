import assert from 'node:assert/strict';
import test from 'node:test';
import {localDatabase} from '../scripts/local-db.mjs';
import {coordinateCropsterQueue} from '../worker/cropster-queue.js';
import {dispatchCropsterWorker} from '../worker/github-cropster.js';
import {readHourlyFeedCheck, syncHourlyFeeds} from '../worker/hourly-feeds.js';

const now = new Date('2026-12-05T14:03:00Z');
const elapsed = minutes => new Date(now.getTime() + minutes * 60_000);

test('a cloud check dispatches the configured workflow once per queued lease window', async () => {
  const DB = localDatabase(':memory:');
  const env = {DB, CROPSTER_GITHUB_ACTIONS_TOKEN:'github_pat_' + 's'.repeat(65)};
  try {
    const job = await coordinateCropsterQueue({env, now});
    let calls = 0;
    const fetcher = async (url, request) => {
      calls++;
      assert.equal(url, 'https://api.github.com/repos/2johnou-create/bmc-weekly-dashboard/actions/workflows/cropster-refresh.yml/dispatches');
      assert.match(request.headers.Authorization, /^Bearer github_pat_/);
      assert.deepEqual(JSON.parse(request.body), {ref:'main', inputs:{refresh_now:'false'}});
      return new Response(null, {status:calls === 1 ? 503 : 204});
    };
    const both = await Promise.all([dispatchCropsterWorker(env, job, {now, fetcher}), dispatchCropsterWorker(env, job, {now, fetcher})]);
    assert.deepEqual(both.sort(), ['failed','recently-requested']);
    assert.equal(calls, 1);
    assert.equal(await dispatchCropsterWorker(env, job, {now:elapsed(6), fetcher}), 'accepted');
    assert.equal(calls, 2);
  } finally { DB.close(); }
});

test('independent feeds retry failure in the same hour and successful checks do not duplicate', async () => {
  const DB = localDatabase(':memory:');
  const env = {DB};
  let checks = 0;
  const collect = async () => [{id:'expenses', status:++checks === 1 ? 'failed' : 'updated'}];
  try {
    const both = await Promise.all([syncHourlyFeeds(env,{now,collect}),syncHourlyFeeds(env,{now,collect})]);
    assert.equal(both.filter(Boolean).length,1);
    assert.equal((await readHourlyFeedCheck(DB,'2026-11-30')).sources[0].status,'failed');
    assert.equal(await syncHourlyFeeds(env,{now:elapsed(5),collect}),null);
    assert.equal((await syncHourlyFeeds(env,{now:elapsed(11),collect})).sources[0].status,'updated');
    assert.equal(await syncHourlyFeeds(env,{now:elapsed(22),collect}),null);
    assert.equal((await syncHourlyFeeds(env,{now:elapsed(58),collect})).sources[0].status,'updated');
    assert.equal(checks,3);
  } finally { DB.close(); }
});
