import assert from 'node:assert/strict';
import test from 'node:test';
import {handleDashboardMcp} from '../worker/background-mcp.js';

const now = new Date('2026-11-23T00:00:00Z');
const jobId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const make = (method, params, owner, id = 1) => new Request('https://dashboard.test/mcp', {method:'POST',headers:{'Content-Type':'application/json',...(owner ? {'oai-authenticated-user-email':owner} : {})},body:JSON.stringify({jsonrpc:'2.0',id,method,params})});

test('background source tools disclose only tool metadata until the trusted Sites owner identity is present', async () => {
  const coordinate = () => assert.fail('Other viewers must never start the source reader');
  const listed = await handleDashboardMcp(make('tools/list'),{}, {coordinate,now});
  assert.deepEqual((await listed.json()).result.tools.map(tool=>tool.name),['refresh_dashboard_sources','check_dashboard_sync','save_verified_roast_tally','audit_dashboard_sync','refresh_light_house','read_last_week_roast_email']);
  for (const owner of [undefined,'someone@example.com']) {
    const reply = await handleDashboardMcp(make('tools/call',{name:'refresh_dashboard_sources',arguments:{}},owner),{}, {coordinate,now});
    assert.equal(reply.status,403);
  }
});

test('Light House has an owner-only refresh that returns only freshness and the window', async () => {
  const env = {privateKey:'PRIVATE_FIXTURE'};
  let reads = 0;
  const readOrdermentum = async options => {
    reads++;
    assert.deepEqual(options,{env,now});
    return {status:'live',asOf:now.toISOString(),openedOn:'2026-11-20',endsOn:'2026-11-24',libertyKg:123,rows:[{kg:123}]};
  };
  const run = (email,args = {}) => handleDashboardMcp(make('tools/call',{name:'refresh_light_house',arguments:args},email),env,{
    now, readOrdermentum, coordinate:() => assert.fail('Light House must not refresh other feeds'),
  });
  assert.equal((await run(undefined)).status,403);
  assert.ok((await (await run('2johnou@gmail.com',{start:'2026-11-01'})).json()).error);
  assert.equal(reads,0);
  const value = await (await run('2johnou@gmail.com')).json();
  assert.deepEqual(value.result.structuredContent,{status:'live',asOf:now.toISOString(),openedOn:'2026-11-20',endsOn:'2026-11-24'});
  assert.equal(reads,1);
  assert.doesNotMatch(JSON.stringify(value),/libertyKg|PRIVATE_FIXTURE/);
});

test('the Monday email uses a verified full Sydney week and needs the authenticated owner', async t => {
  const {localDatabase} = await import('../scripts/local-db.mjs');
  const {needsWeeklyRoastSummary, saveWeeklyRoastSummary} = await import('../worker/weekly-roast-summary.js');
  const DB = localDatabase(':memory:');
  t.after(() => DB.close());
  const now = new Date('2026-12-13T19:30:00Z'); // Monday 06:30 in Sydney
  const owner = '2johnou@gmail.com';
  const request = email => handleDashboardMcp(make('tools/call',{name:'read_last_week_roast_email'},email),{DB},{now});
  const result = async () => (await (await request(owner)).json()).result.structuredContent;
  const reading = {weekStart:'2026-12-07',periodEnd:'2026-12-13',location:'Marrickville',
    observedAt:'2026-12-13T19:29:00Z',roastedKg:1732.635,greenKg:2061,greenValue:26247.22};
  const job = {claimedAt:Date.parse('2026-12-13T19:25:00Z'),now};
  assert.equal((await request('other@example.test')).status,403);
  assert.equal(await needsWeeklyRoastSummary(DB,now),true);
  assert.deepEqual(await result(),{status:'awaiting-data',weekStart:reading.weekStart,weekEnd:reading.periodEnd});
  await assert.rejects(saveWeeklyRoastSummary(DB,{...reading,periodEnd:'2026-12-11'},job),/full-week/);
  await assert.rejects(saveWeeklyRoastSummary(DB,{...reading,greenValue:null},job),/full-week/);
  await assert.rejects(saveWeeklyRoastSummary(DB,{...reading,observedAt:'2026-12-13T19:01:00Z'},job),/full-week/);
  await saveWeeklyRoastSummary(DB,reading,job);
  await saveWeeklyRoastSummary(DB,{...reading,roastedKg:999,observedAt:'2026-12-13T19:27:00Z'},job);
  assert.equal(await needsWeeklyRoastSummary(DB,now),false);
  assert.equal(await needsWeeklyRoastSummary(DB,new Date('2026-12-20T19:30:00Z')),true);
  const report = await result();
  assert.equal(report.status,'ready');
  assert.equal(report.roastedKg,reading.roastedKg);
  assert.equal(report.greenKg,reading.greenKg);
  assert.equal(report.greenValue,reading.greenValue);
  assert.equal(report.email.to,'roaster@blackmarketroasters.com.au');
  assert.equal(report.email.subject,'Marrickville roast report | 2026-12-07 to 2026-12-13');
  assert.match(report.email.body,/1,732\.635 kg[\s\S]*2,061 kg[\s\S]*A\$26,247\.22/);
  assert.match(report.email.body,/dateFrom=2026-12-07&dateTo=2026-12-13&locations=lK0G1/);
});

test('owner background calls share the current-week coordinator and strip unexpected business fields', async () => {
  const calls=[];
  const coordinate = async args => {calls.push(args); return {status:'running',jobId,weekStart:'2026-11-23',phase:'waking',note:'Waking Cropster reader.',retryAfterMs:180000,production:{roastedKg:123},token:'PRIVATE_FIXTURE'};};
  const reply=await handleDashboardMcp(make('tools/call',{name:'refresh_dashboard_sources',arguments:{}},'2johnou@gmail.com'),{sample:true},{coordinate,now});
  const value=await reply.json();
  assert.equal(calls.length,1);
  assert.equal(calls[0].mode,'auto');
  assert.equal(calls[0].weekStart,'2026-11-23');
  assert.equal(value.result.structuredContent.jobId,jobId);
  assert.equal(value.result.structuredContent.retryAfterMs,180000);
  assert.doesNotMatch(JSON.stringify(value),/roastedKg|PRIVATE_FIXTURE|production/);
});

test('status calls retain the durable job reference while malformed, future and excessive arguments cannot start work', async () => {
  const calls=[];
  const coordinate=async args=>{calls.push(args);return {status:'complete',jobId,weekStart:'2026-11-23'};};
  const params={name:'check_dashboard_sync',arguments:{jobId,weekStart:'2026-11-23'}};
  const checked=await handleDashboardMcp(make('tools/call',params,'2johnou@gmail.com'),{}, {coordinate,now});
  assert.equal((await checked.json()).result.structuredContent.status,'complete');
  assert.equal(calls[0].jobId,jobId);
  for (const arguments2 of [{jobId:'wrong'},{jobId,weekStart:'2026-11-24'},{jobId,weekStart:'2026-11-30'},{jobId,secret:'no'}]) {
    const reply=await handleDashboardMcp(make('tools/call',{name:'check_dashboard_sync',arguments:arguments2},'2johnou@gmail.com'),{}, {coordinate,now});
    assert.ok((await reply.json()).error);
  }
  assert.equal(calls.length,1);
});

test('background failures remain safe and never expose raw source URLs or private diagnostics', async () => {
  const coordinate=async()=>{throw new Error('PRIVATE_SOURCE_TOKEN');};
  const reply=await handleDashboardMcp(make('tools/call',{name:'refresh_dashboard_sources'},'2johnou@gmail.com'),{}, {coordinate,now});
  const value=await reply.json();
  assert.equal(value.result.isError,true);
  assert.doesNotMatch(JSON.stringify(value),/PRIVATE_SOURCE_TOKEN/);
});

test('the private tally requires the owner and exact Monday title, serial and twelve stock cells', async () => {
  const {localDatabase}=await import('../scripts/local-db.mjs');
  const {readWeeklyDemand}=await import('../worker/demand.js');
  const DB=localDatabase(':memory:');
  const values={weekStart:'2026-11-23',fileTitle:'ROAST TALLY 23 NOV 2026',fileId:'synthetic_private_weekly_workbook',
    modifiedAt:'2026-11-22T23:55:00Z',weekCommencingSerial:46349,demandKg:800.25,brownStockRows:[10,20,null,0,0,0,0,0,0,0,0,0]};
  const write=(args,email='2johnou@gmail.com')=>handleDashboardMcp(make('tools/call',{name:'save_verified_roast_tally',arguments:args},email),{DB},{now});
  try {
    assert.equal((await write(values,'different@example.com')).status,403);
    for (const change of [{weekCommencingSerial:46342},{brownStockRows:[1,2]},{fileTitle:'ROAST TALLY 16 NOV 2026'}])
      assert.ok((await (await write({...values,...change})).json()).result.isError);
    const saved=(await (await write(values)).json()).result.structuredContent;
    assert.equal(saved.status,'saved');assert.equal(saved.demandKg,undefined);
    for(const change of [{modifiedAt:'2026-11-21T00:00:00Z'},{fileId:'a_different_verified_sheet_id'}])
      assert.ok((await (await write({...values,...change})).json()).result.isError);
    const options={DB,fetch:async()=>new Response('',{status:503}),now:()=>now.getTime()};
    const current=await readWeeklyDemand(values.weekStart,options);
    assert.equal(current.kg,800.25);assert.equal(current.brownOnHandKg,30);assert.equal(current.asOf,values.modifiedAt.replace('Z','.000Z'));
    assert.equal((await readWeeklyDemand('2026-11-16',options)).kg,null);
    assert.equal((await readWeeklyDemand(values.weekStart,{...options,now:()=>now.getTime()+2*86400000})).status,'partial');
  } finally {DB.close();}
});

test('a valid check of a failed job returns its status and cooldown as ordinary tool metadata',async()=>{
  const coordinate=async()=>({status:'failed',phase:'failed',jobId,weekStart:'2026-11-23',safeCode:'READER_HTTP_429',retryAfterMs:600000});
  const reply=await handleDashboardMcp(make('tools/call',{name:'check_dashboard_sync',arguments:{jobId}},'2johnou@gmail.com'),{},{coordinate,now});
  const {result}=await reply.json();
  assert.equal(result.structuredContent.safeCode,'READER_HTTP_429');
  assert.equal(result.structuredContent.retryAfterMs,600000);assert.notEqual(result.isError,true);
});

test('a completed reader reports independent source gaps without exposing values, notes or unknown input', async()=>{
  const coordinate=async()=>({status:'complete',phase:'complete',jobId,weekStart:'2026-11-23',sourceSync:{sources:[
    {id:'production',status:'updated',note:'PRIVATE_FINANCIAL_DETAIL'},{id:'expenses',status:'awaiting-data'},
    {id:'dispatch',status:'partial'},{id:'private_label',status:'updated'},{id:'green',status:'PRIVATE_STATUS'},
  ]}});
  const reply=await handleDashboardMcp(make('tools/call',{name:'check_dashboard_sync',arguments:{jobId}},'2johnou@gmail.com'),{},{coordinate,now});
  const result=(await reply.json()).result;
  assert.deepEqual(result.structuredContent.sourceStates,{production:'updated',expenses:'awaiting-data',dispatch:'partial'});
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE_|private_label/);
});
