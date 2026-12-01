import assert from 'node:assert/strict';
import test from 'node:test';
import {labReport} from '../worker/roastery-lab.js';
import {adjustedRunoutMonth, monthlyDemandChange, poolDemandRates} from '../worker/demand-forecast.js';

const today = '2026-11-26';

function fixture() {
  const groups = [['lh','Liberty Honduras',90],['lb','Liberty Brazil',120],['r','Rhythm China',180],['o','OH Peru',75],['d','Decaf',30]];
  return {
    recipes: {
      decafProfileGroupId:'d',
      runoutProfiles:groups.map(([id,name])=>({id,name,lotIds:[]})),
      rows:[
        {name:'Liberty Blend',signature:'Liberty',components:[{name:'Liberty Honduras',profileGroupId:'lh',percent:50},{name:'Liberty Brazil',profileGroupId:'lb',percent:50}]},
        {name:'Rhythm',signature:'Rhythm',components:[{name:'Rhythm China',profileGroupId:'r',percent:100}]},
        {name:'OH Peru',signature:'OH',components:[{name:'OH Peru',profileGroupId:'o',percent:100}]},
      ],
    },
    loss:{from:'2026-08-01',asOf:'2026-10-31',rows:[
      ...groups.map(([,name,roastedKg])=>({name,greenKg:roastedKg/0.8,roastedKg})),
      {name:'Liberty Blend',roastedKg:210,greenKg:262.5},
    ]},
  };
}

test('monthly roasted demand averages the measured profile outputs and excludes duplicate blend totals',()=>{
  const demand=labReport(fixture(),today).consumption.roastedDemand;
  assert.deepEqual(demand.months,['2026-08','2026-09','2026-10']);
  assert.deepEqual(demand.rows,[{name:'Liberty',monthlyKg:70},{name:'Rhythm',monthlyKg:60},{name:'OH',monthlyKg:25},{name:'Decaf',monthlyKg:10}]);
});

test('unfinished months, unresolved groups and shared profiles cannot inflate the roasted forecast',()=>{
  const data=fixture();
  data.recipes.rows[1].components[0].profileGroupId='lb';
  assert.deepEqual(labReport(data,today).consumption.roastedDemand.rows.map(row=>row.monthlyKg),[null,null,25,10]);
  data.loss.asOf='2026-10-30';
  assert.ok(labReport(data,today).consumption.roastedDemand.rows.every(row=>row.monthlyKg===null));
});

test('each month accepts an independent increase or decrease',()=>{
  const changes={'2026-11':25,'2027-01':-50};
  assert.equal(monthlyDemandChange('2026-11',changes),25);
  assert.equal(monthlyDemandChange('2026-12',changes),0);
  assert.equal(monthlyDemandChange('2027-01',changes),-50);
  assert.equal(monthlyDemandChange('2027-02',{'2027-02':-101}),0);
  assert.equal(monthlyDemandChange('2027-02',{'2027-02':Infinity}),0);
});

test('runout applies seasonal changes to the same partial inventory month and keeps baseline by default',()=>{
  const pool={asOf:'2026-11-15',depletionMonth:'2027-03',totalKg:450,avgMonthlyKg:100};
  assert.equal(adjustedRunoutMonth(pool,'2026-11',{}),'2027-03');
  assert.equal(adjustedRunoutMonth(pool,'2026-11',{'2026-12':100}),'2027-02');
  assert.equal(adjustedRunoutMonth(pool,'2026-11',{'2027-01':-50}),'2027-04');
  assert.equal(adjustedRunoutMonth(pool,'2026-11',{'2026-12':100,'2027-01':-100}),'2027-03');
  assert.equal(adjustedRunoutMonth(pool,'2026-11',{'2027-04':100}),'2027-03');
  assert.equal(adjustedRunoutMonth(pool,'2027-01',{'2026-12':100}),'2027-03');
  assert.equal(adjustedRunoutMonth({...pool,depletionMonth:null},'2026-11',{'2026-12':100}),null);
});

test('runout keeps exact boundaries and only treats the remainder of the current month as available',()=>{
  const pool={asOf:'2026-11-15',depletionMonth:'2026-12',totalKg:100,avgMonthlyKg:100};
  assert.equal(adjustedRunoutMonth(pool,'2026-11',{'2026-11':100}),'2026-11');
  assert.equal(adjustedRunoutMonth({...pool,projectionInputs:{quantityKg:100.001,monthlyKg:100}},'2026-11',{'2026-11':100}),'2026-12');
});

test('custom roasted averages scale just their part of a shared green pool',()=>{
  const pool={asOf:'2026-11-15',depletionMonth:'2027-03',totalKg:450,avgMonthlyKg:100,
    forecastUse:[{name:'Liberty',monthlyGreenKg:50},{name:'Rhythm',monthlyGreenKg:40}]};
  const baseline={Liberty:40,Rhythm:30};
  assert.deepEqual(poolDemandRates(pool,{Liberty:80},baseline),{plannedKg:140,otherKg:10});
  assert.equal(adjustedRunoutMonth(pool,'2026-11',{}, {Liberty:80},baseline),'2027-02');
  assert.equal(adjustedRunoutMonth(pool,'2026-11',{'2026-12':100},{Liberty:80},baseline),'2027-01');
  assert.equal(adjustedRunoutMonth(pool,'2026-11',{}, {},baseline),'2027-03');
  const exclusive={...pool,forecastUse:[{name:'Liberty',monthlyGreenKg:100}]};
  assert.equal(adjustedRunoutMonth(exclusive,'2026-11',{}, {Liberty:0},baseline),null);
});

test('Cropster profile weights apportion one shared stock pool without adding stock or use',()=>{
  const data=fixture();
  const lot={name:'Shared green',lotId:'shared-green',location:'Roastery',kg:1200,pricePerKg:10};
  data.inventory={asOf:today,allLocationsComplete:true,rows:[lot]};
  data.recipes.runoutProfiles=data.recipes.runoutProfiles.map(profile=>['lh','r'].includes(profile.id)
    ? {...profile,lotIds:[lot.lotId],linksComplete:true} : profile);
  data.use={months:['2026-08','2026-09','2026-10'].map(month=>({month,complete:true,rows:[{name:lot.name,lotId:lot.lotId,kg:300}]}))};
  const pool=labReport(data,today).consumption.runoutPools.find(pool=>pool.profileGroupIds.includes('lh'));
  assert.deepEqual(pool.forecastUse,[{name:'Liberty',monthlyGreenKg:100},{name:'Rhythm',monthlyGreenKg:200}]);
  assert.equal(pool.totalKg,1200);
  assert.equal(pool.avgMonthlyKg,300);
});
