import assert from "node:assert/strict";
import test from "node:test";
import { zipSync, strToU8 } from "../vendor/fflate.mjs";
import { readSupplierContracts, shipmentWindow } from "../worker/supplier-contracts.js";
import { addDatedSupply, calendarSupplyState, listBeislerSidamo, projectDatedSupply } from "../worker/supply-forecast.js";
import { labReport, mergeGreenCoverage } from "../worker/roastery-lab.js";

const lot = (name, ...locations) => ({name, locations:locations.map(([name, kg]) => ({name, kg}))});
const pool = (poolId, ...lots) => ({poolId, lotRows:lots, totalKg:1000, profileNames:["Test profile"], asOf:"2026-12-01",
  projectionInputs:{monthlyKg:310}, usedFor:["Liberty"], forecastUse:[{name:"Liberty",monthlyGreenKg:310}]});
const booking = (supplier, id, grade, kg, label) => ({supplier, id, grade, kg, ...shipmentWindow(label)});

test("supplier windows retain their written years and exact release dates", () => {
  assert.deepEqual(shipmentWindow("SEP26-MAY27"),{from:"2026-09-01",through:"2027-05-31"});
  assert.deepEqual(shipmentWindow("Jul-2027 to Dec-2027"),{from:"2027-07-01",through:"2027-12-31"});
  assert.deepEqual(shipmentWindow("JUL - DEC 27"),{from:"2027-07-01",through:"2027-12-31"});
  assert.deepEqual(shipmentWindow("12-Feb-27"),{from:"2027-02-12",through:"2027-02-12"});
  assert.equal(shipmentWindow("Move up to Dec"),null);
  assert.equal(shipmentWindow("31-Feb-27"),null);
});

test("future supplier kilos are capped by matching Cropster balances, kept out of opening stock, and used once", () => {
  const crop = pool("brazil", lot("Brazil Agueda NY2/3 (JUN-27)",["Marrickville",60],["IAC",880]),
    lot("Brazil Bom Dia",["IAC",300]), lot("Other stock",["List-Beisler",90]));
  const report = addDatedSupply([crop],{records:[
    booking("IAC","a","Brazil Agueda SC 16",1000,"Jun-2027 to Dec-2027"),
    booking("IAC","b","Brazil Bom Dia",350,"Aug-2026 to Nov-2026"),
  ]})[0];
  assert.equal(report.supply.warehouseKg,60);
  assert.equal(report.supply.undatedKg,90);
  assert.deepEqual(report.supply.arrivals.map(({kg,from,through})=>({kg,from,through})),[
    {kg:300,from:"2026-08-01",through:"2026-11-30"},
    {kg:880,from:"2027-06-01",through:"2027-12-31"},
  ]);
});

test("separately priced future bookings do not take existing balances or count a matching receipt twice", () => {
  const existing = lot("Brazil Agueda (JUN-27)", ["IAC",11977]);
  existing.locations[0].pricePerKg = 9.81;
  const future = {...booking("IAC","new-may","Brazil Agueda",4130,"May-2027 to Jun-2027"),basis:"Future booking",pricePerKg:10.03};
  const current = booking("IAC","existing","Brazil Agueda",11977,"Jun-2027 to Dec-2027");
  const forecast = stock => addDatedSupply([stock],{records:[current,future]})[0].supply;
  const fresh = forecast(pool("brazil",existing));
  assert.deepEqual(fresh.arrivals.map(({id,kg,from})=>({id,kg,from})),[
    {id:"new-may",kg:4130,from:"2027-05-01"}, {id:"existing",kg:11977,from:"2027-06-01"},
  ]);
  const received = lot("Brazil Agueda (MAY-27)", ["IAC",3500], ["Marrickville",400]);
  received.locations.forEach(position => { position.pricePerKg = 10.03; });
  const entered = forecast(pool("brazil",existing,received));
  assert.equal(entered.warehouseKg,400);
  assert.equal(entered.arrivals.find(item=>item.id==="new-may").kg,3500);
  assert.equal(entered.arrivals.find(item=>item.id==="existing").kg,11977);
  assert.equal(forecast({...pool("brazil",existing),asOf:"2027-05-01"}).arrivals.some(item=>item.id==="new-may"),false);
});

test("a nominated PNG booking uses the exact Cropster lot balance without adding the original volume", () => {
  const current = {...lot("PNG Korofeigu Organic B (JUL-DEC27)",["IAC",600],["Marrickville",120]),lotId:"PG-0174"};
  const next = {...booking("IAC","png","PNG Korofeigu Organic B",1440,"Jul-2027 to Dec-2027"),
    basis:"Cropster balance",lotId:"PG-0174",pricePerKg:12.16};
  const [report] = addDatedSupply([pool("oh",current)],{records:[next]});
  assert.equal(report.supply.warehouseKg,120);
  assert.deepEqual(report.supply.arrivals.map(({kg,from})=>({kg,from})),[{kg:600,from:"2027-07-01"}]);
});

test("a dated replacement in Cropster covers the uniquely linked pool from its supplier window", () => {
  const crop = pool("shared-brazil", lot("Brazil Agueda",["Marrickville",50]), lot("Brazil Bom Dia",["IAC",300]));
  const replacement = lot("Brazil Agueda (JUN-27)",["IAC",1200],["Marrickville",30]);
  const decaf = lot("Brazil Santos Decaf (JUN-27)",["COFICOM",100]);
  const plan = {records:[
    booking("IAC","replacement","Brazil Agueda SC 16",1300,"Jun-2027 to Dec-2027"),
    booking("IAC","other","Brazil Agueda SC 16",900,"Feb-2027"),
    booking("Volcafe","unrelated","Brazil Santos 15/16 FC",100,"Jun-2027"),
  ]};
  const [report] = addDatedSupply([crop], plan, [replacement, decaf]);
  assert.equal(report.supply.warehouseKg,50);
  assert.deepEqual(report.supply.arrivals.map(({id,kg,from,through})=>({id,kg,from,through})),[
    {id:"replacement",kg:1200,from:"2027-06-01",through:"2027-12-31"},
  ]);
  const months = projectDatedSupply(report,{}, {}, {Liberty:250},"2026-12","2027-07");
  assert.equal(months["2027-05"].earlyArrivalKg,0);
  assert.equal(months["2027-06"].earlyArrivalKg,1200);
  assert.equal(months["2027-07"].earlyOpeningKg,months["2027-06"].earlyClosingKg);
  assert.equal(months["2027-07"].earlyArrivalKg,0);
  assert.equal(months["2027-07"].firstGap,null);
});

test("a confirmed balance outlives the written window and a dated lot cannot cover days before it opens", () => {
  const crop = pool("brazil", lot("Brazil Bom Dia",["IAC",350]));
  const [report] = addDatedSupply([crop],{records:[
    booking("IAC","carry","Brazil Bom Dia",350,"Sep-2026 to Nov-2026"),
  ]});
  report.supply.arrivals.push(booking("IAC","later","Brazil Bom Dia",620,"2027-01-15"));
  const projection = projectDatedSupply(report,{}, {}, {Liberty:250},"2026-12","2027-03");
  assert.equal(projection["2026-12"].earlyClosingKg,50);
  assert.equal(projection["2026-12"].lateClosingKg,50);
  assert.equal(projection["2027-01"].firstGap,"2027-01-06");
  assert.equal(projection["2027-02"].earlyOpeningKg,450);
  assert.equal(projection["2027-02"].firstGap,null);
  assert.ok(Math.abs(projection["2027-03"].earlyOpeningKg - 140) < 1e-8);
});

test("identical grade keys in separate lot pools cannot duplicate supplier volume", () => {
  const first = pool("first", lot("Brazil Santos 15/16 FC",["COFICOM",150]));
  const second = pool("second", lot("Brazil Santos 15/16 FC",["COFICOM",250]));
  const reports = addDatedSupply([first,second],{records:[booking("Volcafe","a","BR Santos Scr 15/16 FC",400,"SEP26-MAY27")]});
  assert.deepEqual(reports.map(item=>item.supply.arrivals.length),[0,0]);
  assert.deepEqual(reports.map(item=>item.supply.undatedKg),[150,250]);
});

test("demand surges and custom averages change the gap but never the booked shipment date", () => {
  const report = {...pool("brazil"), supply:{warehouseKg:100,undatedKg:650,arrivals:[
    booking("IAC","a","Brazil",500,"2026-12-20"),
  ]}};
  const normal = projectDatedSupply(report,{}, {}, {Liberty:250},"2026-12","2027-01");
  const stressed = projectDatedSupply(report,{"2026-12":100}, {}, {Liberty:250},"2026-12","2027-01");
  const custom = projectDatedSupply(report,{}, {Liberty:500}, {Liberty:250},"2026-12","2027-01");
  assert.equal(normal["2026-12"].firstGap,"2026-12-12");
  assert.equal(normal["2026-12"].shortageKg,80);
  assert.equal(stressed["2026-12"].firstGap,"2026-12-07");
  assert.deepEqual(stressed["2026-12"],custom["2026-12"]);
  assert.equal(custom["2027-01"].demandKg,620);
  assert.equal(normal["2026-12"].earlyArrivalKg,500);
  assert.equal(stressed["2026-12"].lateArrivalKg,500);
  assert.equal(normal["2026-12"].earlyClosingKg,380);
});

test("an open month window can cover a gap only under the early-release estimate", () => {
  const report = {...pool("decaf"), supply:{warehouseKg:100,undatedKg:0,arrivals:[
    booking("IAC","a","Decaf",500,"Dec-2026"),
  ]}};
  const month = projectDatedSupply(report,{}, {}, {Liberty:250},"2026-12","2026-12")["2026-12"];
  assert.equal(month.firstGap,null);
  assert.equal(month.lateFirstGap,"2026-12-12");
  assert.equal(month.lateShortageKg,190);
  assert.equal(month.earlyClosingKg,300);
  assert.equal(month.lateClosingKg,490);
});

test("Cofi-Com releases at the start of its window and its unused balance carries forward into supplier drawdown", () => {
  const report = {...pool("brazil"), supply:{warehouseKg:100,undatedKg:0,arrivals:[
    booking("Volcafe","a","Brazil",300,"Dec-2026 to Jan-2027"),
    booking("IAC","b","Brazil",620,"Jan-2027"),
  ]}};
  const months = projectDatedSupply(report,{}, {}, {Liberty:250},"2026-12","2027-02");
  const december = months["2026-12"], january = months["2027-01"], february = months["2027-02"];
  assert.equal(december.lateFirstGap,null);
  assert.equal(december.lateArrivalKg,300);
  assert.deepEqual(december.drawdown,[{supplier:null,kg:100},{supplier:"Cofi-Com",kg:200}]);
  assert.equal(january.firstGap,null);
  assert.equal(january.lateFirstGap,"2027-01-11");
  assert.deepEqual(january.drawdown,[{supplier:"Cofi-Com",kg:100},{supplier:"IAC",kg:210}]);
  assert.deepEqual(february.drawdown.map(row=>row.supplier),["IAC"]);
});

test("a future Cofi-Com window still leaves a booking gap before the start date", () => {
  const report = {...pool("brazil"), supply:{warehouseKg:0,undatedKg:0,arrivals:[
    booking("Cofi-Com","a","Brazil",620,"Jan-2027"),
  ]}};
  const months = projectDatedSupply(report,{}, {}, {Liberty:250},"2026-12","2027-01");
  assert.equal(calendarSupplyState(months["2026-12"],null,false),"booking");
  assert.deepEqual(months["2026-12"].drawdown,[]);
  assert.equal(calendarSupplyState(months["2027-01"],null,false),"covered");
  assert.deepEqual(months["2027-01"].drawdown,[{supplier:"Cofi-Com",kg:310}]);
});

test("Liberty uses the live Sidamo lot balances once, before and after linking or transferring stock", () => {
  const today = "2026-12-02";
  const current = {lotId:"sidamo-current",name:"Ethiopian Sidamo",location:"Marrickville",kg:100};
  const booked = {lotId:listBeislerSidamo.lotId,name:"ET Sidamo LB Stock"};
  const profileId = listBeislerSidamo.profileGroupId;
  const data = {
    inventory:{asOf:today,allLocationsComplete:true,rows:[
      current,{...booked,location:"Marrickville",kg:250},{...booked,location:"List-Beisler",kg:500},
    ]},
    recipes:{
      rows:[{name:"Liberty",signature:"Liberty",components:[
        {name:"Liberty Ethiopia",coffee:current.name,profileGroupId:profileId,percent:100},
      ]}],
      runoutProfiles:[{id:profileId,name:"Liberty Ethiopia",linksComplete:true,lotIds:[current.lotId]}],
    },
    use:{months:["2026-09","2026-10","2026-11"].map(month=>({month,complete:true,rows:[{...current,kg:300}]}))},
  };
  function getPool() {
    const report = labReport(data,today);
    const coverage = mergeGreenCoverage(report.consumption,report.prices,{},today);
    return coverage.groups[0].columns[0].runout;
  }
  const before = getPool();
  assert.equal(before.totalKg,850);
  assert.equal(before.supply.warehouseKg,350);
  assert.deepEqual(before.supply.arrivals.map(({supplier,kg,releasePending})=>({supplier,kg,releasePending})),[
    {supplier:"List & Beisler",kg:500,releasePending:true},
  ]);
  const forecast = projectDatedSupply(before,{}, {}, {},"2026-12","2027-02");
  assert.equal(calendarSupplyState(forecast["2026-12"]),"covered");
  assert.equal(calendarSupplyState(forecast["2027-01"]),"release");
  assert.ok(forecast["2026-12"].drawdown.some(row=>row.supplier==="List & Beisler" && row.kg>0));

  data.recipes.runoutProfiles[0].lotIds.push(booked.lotId);
  assert.deepEqual(getPool().supply,before.supply);
  data.inventory.rows[1].kg += 200;
  data.inventory.rows[2].kg -= 200;
  const after = getPool();
  assert.equal(after.totalKg,850);
  assert.equal(after.supply.warehouseKg,550);
  assert.equal(after.supply.arrivals[0].kg,300);
});

test("OH draws from PNG Organic from the switch date while retaining measured OH demand and supplier windows", () => {
  const today = "2026-12-02";
  const months = ["2026-09","2026-10","2026-11"];
  const peru = {lotId:"peru",name:"Peru Organic",location:"Marrickville",kg:500};
  const january = {lotId:"PG-0160",name:"PNG Korofeigu Organic B (JUN-27)",location:"IAC",kg:950};
  const july = {lotId:"png-july",name:"PNG Korofeigu Organic B (JUL-DEC27)",location:"IAC",kg:400};
  const data = {
    inventory:{asOf:today,allLocationsComplete:true,rows:[peru,january,{...january,location:"Marrickville",kg:100},july]},
    recipes:{
      rows:[{name:"OH Peru",signature:"OH",components:[{name:"OH Peru",coffee:peru.name,profileGroupId:"oh",percent:100}]}],
      runoutProfiles:[{id:"oh",name:"OH Peru",linksComplete:true,lotIds:[peru.lotId]}],
    },
    use:{months:months.map(month=>({month,complete:true,rows:[{name:peru.name,lotId:peru.lotId,kg:100}]}))},
    loss:{from:"2026-09-01",asOf:"2026-11-30",rows:[{name:"OH Peru",greenKg:360,roastedKg:300,batches:10}]},
  };
  const report = labReport(data,today);
  const plan = {columns:[{id:"H",origin:"Peru",cells:[]}],supplierShipments:{records:[
    booking("IAC","2000692","PNG Korofeigu Organic B",950,"Jan-2027 to Jun-2027"),
  ]}};
  const coverage = mergeGreenCoverage(report.consumption,report.prices,plan,today);
  const oh = coverage.groups.find(group=>group.name==="OH").columns[0];
  assert.equal(oh.label,"PNG Organic");
  assert.equal(oh.runout.avgMonthlyKg,120);
  assert.equal(oh.runout.supply.warehouseKg,100);
  assert.deepEqual(oh.runout.supply.arrivals.map(({kg,from})=>({kg,from})),[
    {kg:950,from:"2027-01-01"},
    {kg:400,from:"2027-07-01"},
  ]);
  const forecast = projectDatedSupply(oh.runout,{}, {}, {OH:100},"2026-12","2027-08");
  assert.equal(forecast["2026-12"].earlyArrivalKg,0);
  assert.equal(forecast["2027-01"].earlyArrivalKg,950);
  assert.equal(forecast["2027-06"].earlyArrivalKg,0);
  assert.equal(forecast["2027-07"].earlyArrivalKg,400);
  assert.equal(forecast["2027-08"].firstGap,null);
});

function exportFixture(image = new Uint8Array([1,2,3])) {
  const cells = Object.entries({A1:"Volcafe Updated 1/12/2026", A3:"IAC Updated 1/12/2026",
    B4:"S.Ctr.", G4:"Grade", K4:"Remaining quantity (kg)", L4:"Shipment",
    G5:"Brazil Agueda", L5:"Jun-2027 to Dec-2027", G6:"Brazil Bom Dia", L6:"Aug-2026 to Nov-2026",
    A10:"Confirmed supplier bookings", A11:"Supplier", B11:"Contract no.", C11:"Contract date", D11:"Grade",
    E11:"Bags", F11:"Kg per bag", G11:"Contract kg", H11:"Shipment", I11:"AUD/kg", J11:"Cropster lot", K11:"Forecast basis", L11:"Source",
    A12:"IAC", B12:"202", D12:"Brazil Agueda", H12:"May-2027 to Jun-2027", K12:"Future booking"})
    .map(([key,value])=>`<c r="${key}" t="inlineStr"><is><t>${value}</t></is></c>`).join("") +
    Object.entries({B5:"101.0",I5:"10.0",J5:60,K5:600,B6:102,I6:3,J6:60,K6:170,E12:70,F12:59,G12:4130,I12:10.03})
      .map(([key,value])=>`<c r="${key}"><v>${value}</v></c>`).join("");
  const files = {
    "xl/workbook.xml":'<workbook><sheet name="CONTRACTS" r:id="rId1"/></workbook>',
    "xl/_rels/workbook.xml.rels":'<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    "xl/styles.xml":"<styleSheet><cellXfs><xf/></cellXfs></styleSheet>",
    "xl/worksheets/sheet1.xml":`<worksheet><sheetData>${cells}</sheetData><drawing r:id="draw"/></worksheet>`,
    "xl/worksheets/_rels/sheet1.xml.rels":'<Relationships><Relationship Id="draw" Target="../drawings/drawing1.xml"/></Relationships>',
    "xl/drawings/drawing1.xml":'<xdr:wsDr><xdr:oneCellAnchor><xdr:from><xdr:row>1</xdr:row></xdr:from><a:blip r:embed="img"/></xdr:oneCellAnchor></xdr:wsDr>',
    "xl/drawings/_rels/drawing1.xml.rels":'<Relationships><Relationship Id="img" Target="../media/image1.png"/></Relationships>',
  };
  return zipSync({...Object.fromEntries(Object.entries(files).map(([key,value])=>[key,strToU8(value)])), "xl/media/image1.png":image});
}

test("supplier tables validate remaining kg and a changed image never reuses its transcription", async () => {
  const picture = new Uint8Array([1,2,3]);
  const sha256 = Buffer.from(await crypto.subtle.digest("SHA-256",picture)).toString("hex");
  const snapshot = JSON.stringify({sha256,asOf:"2026-12-01",reportedTotalKg:120,rows:[["1","CO Supremo",100,"DEC26-MAY27"]]});
  const result = await readSupplierContracts(exportFixture(picture),snapshot);
  assert.deepEqual(result.records.map(({supplier,id,kg})=>({supplier,id,kg})),[
    {supplier:"Volcafe",id:"1",kg:100},{supplier:"IAC",id:"101",kg:600},{supplier:"IAC",id:"202",kg:4130},
  ]);
  assert.equal(result.records.at(-1).basis,"Future booking");
  assert.equal(result.sources[0].unreconciledKg,20);
  assert.equal(result.sources[1].skipped,1);
  const changed = await readSupplierContracts(exportFixture(new Uint8Array([3,2,1])),snapshot);
  assert.equal(changed.sources[0].status,"image-needs-review");
  assert.deepEqual(changed.records.map(row=>row.supplier),["IAC","IAC"]);
});

test("the calendar flags booking gaps even on contracted lanes, and separates release risk and missing data", () => {
  const report = {...pool("decaf"), supply:{warehouseKg:100,undatedKg:0,arrivals:[
    booking("IAC","a","Decaf",500,"Dec-2026"),
  ]}};
  const december = projectDatedSupply(report,{}, {}, {Liberty:250},"2026-12","2027-01");
  assert.equal(calendarSupplyState(december["2026-12"],"contracted",false),"release");
  assert.equal(calendarSupplyState(december["2027-01"],"contracted",false),"booking");
  assert.equal(calendarSupplyState({firstGap:null,lateFirstGap:null},"gap",false),"covered");
  assert.equal(calendarSupplyState(null,"contracted",false),"planned");
  assert.equal(calendarSupplyState(null,"gap",false),"unknown");
  assert.equal(calendarSupplyState(december["2027-01"],"contracted",true),"booked");
  assert.equal(calendarSupplyState(null,"gap",true),"past");
});
