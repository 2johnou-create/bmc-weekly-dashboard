import assert from 'node:assert/strict';
import test from 'node:test';
import { localDatabase } from '../scripts/local-db.mjs';
import { invoiceFields } from '../worker/green-invoice-fields.js';
import { getInvoicePdf, invoiceCalendar, readInvoiceCalendar, receiveInvoice, saveInvoiceMailboxCheck } from '../worker/green-invoices.js';
import worker from '../worker/index.js';

function sampleInvoice(amount = '12,973.57') {
  return [
    'T A X I N V O I C E', 'Black Market Roaster Client U1-TEST',
    'Invoice Number U1-TEST123', 'Invoice Date 17.12.2026',
    'Brazil and Peru green coffee', 'AUD ' + amount, '+ 0.00% GST AUD 0.00', '-------------------',
    'AUD ' + amount, '=================', 'FIS', 'Payment: 60 days from date of invoice',
    'Payment due date: 15.02.27', 'InterAmerican Coffee Pty Ltd',
  ];
}

function samplePdf(lines) {
  const contents = 'BT /F1 12 Tf 70 740 Td 16 TL\n' + lines.map(line => '(' + line + ') Tj T*').join('\n') + '\nET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + contents.length + ' >>\nstream\n' + contents + '\nendstream',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
    return offset;
  });
  const xref = pdf.length;
  pdf += 'xref\n0 6\n0000000000 65535 f \n' +
    offsets.map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('') +
    'trailer\n<< /Root 1 0 R /Size 6 >>\nstartxref\n' + xref + '\n%%EOF';
  return new TextEncoder().encode(pdf);
}

test('IAC uses the final payable amount on its invoice and the printed due date', () => {
  assert.deepEqual(invoiceFields(sampleInvoice().join('\n'), 'iac'), {
    reference:'U1-TEST123', invoiceDate:'2026-12-17', dueDate:'2027-02-15', dueBasis:'invoice', amountCents:1297357, currency:'AUD',
  });
});

test('payment terms need a verified invoice date, currency and buyer are explicit checks', () => {
  const invoice = 'Coficom Tax Invoice\nBlack Market Coffee\nInvoice no. SI6789\nInvoice Date 17/12/2026\nBrazil coffee\nPayment terms 60 days from date of invoice\nTotal Amount Due A$10,234.56';
  const fields = invoiceFields(invoice, 'volcafe');
  assert.equal(fields?.dueBasis, 'terms');
  assert.equal(fields?.dueDate, '2027-02-15');
  assert.equal(fields?.currency, 'AUD');
  assert.equal(invoiceFields(invoice.replace('Black Market Coffee', 'A Different Customer'), 'volcafe'), null);
  assert.equal(invoiceFields(invoice.replace('A$', '$'), 'volcafe').currency, null);
  assert.equal(invoiceFields(invoice.replace('Tax Invoice', 'Pro-forma invoice'), 'volcafe'), null);
});

test('conflicting copies stay out of due totals and shipments keep their own windows', () => {
  const release = { supplier:'Volcafe', id:'S-TEST', grade:'Brazil', kg:60, from:'2027-02-01', through:'2027-03-31' };
  const original = { id:'one', supplier:'volcafe', reference:'SI6789', dueDate:'2027-02-15', amountCents:100, currency:'AUD' };
  const equivalent = { ...original, id:'two', reference:'SI-6789' };
  const revised = { ...original, id:'three', amountCents:200 };
  const purchases = { contracts:{ records:[release] }, events:[
    { kind:'ordered', supplier:'COFICOM', date:'2026-12-07', dueDate:'2026-02-07', value:100, invoice:'Ordered', coffee:'Brazil' },
  ] };
  assert.equal(invoiceCalendar([original, equivalent], purchases, '2026-12-18').invoices.length, 1);
  const conflict = invoiceCalendar([original, revised], purchases, '2026-12-18');
  assert.equal(conflict.invoices.length, 0);
  assert.equal(conflict.review.every(row => row.conflict), true);
  assert.equal(conflict.contracts[0].through, '2027-03-31');
  assert.equal(conflict.plannedPayments[0].dueDate, null);
});

test('monthly snapshot sums due dates by source and currency without counting matched sheet copies', () => {
  const base = { supplier:'volcafe', kind:'ordered', date:'2026-12-18', dueDate:'2027-01-07', value:100.33, coffee:'Brazil' };
  const coficom = { ...base, invoice:'Ordered\nSI2605526' };
  const list = { ...base, supplier:'Others', coffee:'LS\nEthiopia', invoice:'ordered\n501422', value:229.99 };
  const iac = { ...base, supplier:'INTERAMERICA', invoice:'U1-2603166', dueDate:'2027-02-15', value:300 };
  const invalid = { ...base, invoice:'SI2604831', dueDate:'2026-01-07' };
  const invoice = { id:'one', supplier:'volcafe', reference:'INVSI2605526', dueDate:'2027-01-07', amountCents:10033, currency:'AUD' };
  const usdInvoice = { ...invoice, id:'two', reference:'SI2604830', currency:'USD', amountCents:14055 };
  const confirmed = invoiceCalendar([invoice, usdInvoice], {
    contracts:{ supplierShipments:{ records:[{ supplier:'IAC', id:'EXAMPLE', from:'2027-02-01', through:'2027-03-31' }] } },
    events:[coficom, list, list, iac, invalid],
  }, '2026-12-18');
  assert.deepEqual(confirmed.monthly, {
    '2027-01':{ verifiedCents:{ AUD:10033, USD:14055 }, orderPlanCents:22999 },
    '2027-02':{ verifiedCents:{}, orderPlanCents:30000 },
  });
  assert.equal(confirmed.contracts[0].id, 'EXAMPLE');
  assert.deepEqual(invoiceCalendar([], { events:[coficom, list, invalid] }, '2026-12-18').monthly['2027-01'],
    { verifiedCents:{}, orderPlanCents:33032 });
});

test('PDF intake, idempotent storage, invoice calendar and private download work end to end', async () => {
  const DB = localDatabase(':memory:');
  const files = new Map();
  const env = { DB, INVOICE_PDFS: {
    async put(id, bytes) { files.set(id, bytes); },
    async get(id) { const body = files.get(id); return body && { body, size:body.length }; },
  } };
  const now = new Date('2026-12-18T01:00:00Z');
  const input = samplePdf(sampleInvoice());
  const makeRequest = () => new Request('https://bmc.example/api/green-invoices/intake', {
    method:'POST', body:input,
    headers:{ 'Content-Type':'application/pdf', 'X-Invoice-Mailbox':'roaster@blackmarketroasters.com.au',
      'X-Invoice-Sender':'accounts.iaca@nkg.coffee', 'X-Invoice-Received':'2026-12-17', 'X-Invoice-Filename':'IAC-invoice.pdf' },
  });
  try {
    assert.equal((await receiveInvoice(env, makeRequest(), now)).status, 'recorded');
    assert.equal((await receiveInvoice(env, makeRequest(), now)).status, 'duplicate');
    await saveInvoiceMailboxCheck(DB, { mailbox:'roaster@blackmarketroasters.com.au', coverageStart:'2026-06-21', pending:0, unverified:0 }, now);
    const calendar = await readInvoiceCalendar(DB, {}, now);
    assert.equal(calendar.mailbox.status, 'current');
    assert.equal(calendar.invoices[0].dueDate, '2027-02-15');
    const id = calendar.invoices[0].id;
    const pdf = await getInvoicePdf(env, id, { 'Cache-Control':'no-store' });
    assert.equal(pdf.headers.get('Content-Disposition'), 'attachment; filename="IAC-invoice.pdf"');
    assert.deepEqual(new Uint8Array(await pdf.arrayBuffer()), input);
    const denied = await worker.fetch(new Request('https://bmc.example/api/green-invoices/pdf/' + id), env);
    assert.equal(denied.status, 401);
    assert.equal((await worker.fetch(makeRequest(), env)).status, 401);
  } finally { DB.close(); }
});
