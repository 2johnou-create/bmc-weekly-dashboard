import { getDocumentProxy } from "unpdf";
import { HttpError } from "./auth.js";
import { invoiceFields, invoiceSuppliers, supplierForPlan, supplierForSender } from "./green-invoice-fields.js";
import { sydneyDate, validDate } from "./metrics.js";

export const MAILBOX = "roaster@blackmarketroasters.com.au";
const PDF_LIMIT = 4 * 1024 * 1024;
const PAGE_LIMIT = 12;
const complete = row => Boolean(row.reference && row.dueDate && row.amountCents && row.currency);
const normalizedRef = reference => reference?.toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/^INV(?=SI[0-9]+$)/, "");
const referenceKey = row => row.supplier + ":" + normalizedRef(row.reference);
const planReferencePatterns = {
  volcafe: /\b(?:INV[ -]*)?(SI[ -]*[0-9]{6,})\b/gi,
  iac: /\b(U1[ -]+[0-9]{6,})\b/gi,
  list: /\b([0-9]{5,10})\b/g,
};

function planReference(supplier, source) {
  const matches = new Set([...String(source || "").matchAll(planReferencePatterns[supplier])]
    .map(match => normalizedRef(match[1])));
  return matches.size === 1 ? [...matches][0] : null;
}

async function readPdf(request) {
  if (request.headers.get("content-type")?.split(";")[0] !== "application/pdf" || !request.body) throw new HttpError("A PDF attachment is required.", 415);
  if (Number(request.headers.get("content-length")) > PDF_LIMIT) throw new HttpError("The PDF exceeds 4 MB.", 413);
  const reader = request.body.getReader();
  const parts = [];
  let bytes = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > PDF_LIMIT) { await reader.cancel(); throw new HttpError("The PDF exceeds 4 MB.", 413); }
      parts.push(part.value);
    }
  } finally { reader.releaseLock(); }
  const pdf = new Uint8Array(bytes);
  let offset = 0;
  for (const part of parts) { pdf.set(part, offset); offset += part.byteLength; }
  if (String.fromCharCode(...pdf.subarray(0, 5)) !== "%PDF-") throw new HttpError("The attachment is not a PDF.", 415);
  return pdf;
}

function fileName(value) {
  try {
    const cleaned = decodeURIComponent(value ?? "").replace(/[^a-z0-9_.() -]/gi, "_").replace(/^\.+/, "").slice(0, 150);
    return /\.pdf$/i.test(cleaned) ? cleaned : "Supplier invoice.pdf";
  } catch { return "Supplier invoice.pdf"; }
}

async function pdfText(bytes) {
  const document = await getDocumentProxy(bytes.slice(), {
    isEvalSupported: false, useSystemFonts: false, useWasm: false, disableFontFace: true, stopAtErrors: true,
  });
  try {
    if (document.numPages > PAGE_LIMIT) return "";
    const lines = [];
    let length = 0;
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
      const page = await document.getPage(pageNumber);
      const content = await page.getTextContent();
      const line = content.items.map(item => item.str !== undefined ? item.str + (item.hasEOL ? "\n" : " ") : "").join("");
      length += line.length;
      if (length > 96_000) return "";
      lines.push(line);
    }
    return lines.join("\n");
  } finally { await document.destroy(); }
}

export async function receiveInvoice(env, request, now = new Date()) {
  const supplier = supplierForSender(request.headers.get("x-invoice-sender"));
  const receivedOn = request.headers.get("x-invoice-received");
  if (request.headers.get("x-invoice-mailbox") !== MAILBOX || !supplier ||
    !validDate(receivedOn) || receivedOn > sydneyDate(now)) throw new HttpError("A verified BMC invoice source is required.", 400);
  if (!env.INVOICE_PDFS) throw new HttpError("The invoice archive is unavailable.", 503);
  const bytes = await readPdf(request);
  const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(byte => byte.toString(16).padStart(2, "0")).join("");
  const found = await env.DB.prepare("SELECT digest FROM green_supplier_invoices WHERE digest = ?").bind(digest).first();
  if (found) return { status: "duplicate" };
  let details;
  try { details = invoiceFields(await pdfText(bytes), supplier); }
  catch { return { status: "unverified" }; }
  if (!details) return { status: "unverified" };

  await env.INVOICE_PDFS.put("invoice/" + digest, bytes, { httpMetadata: { contentType: "application/pdf" } });
  await env.DB.prepare(`INSERT INTO green_supplier_invoices
    (digest,supplier,reference,invoice_date,due_date,due_basis,currency,amount_cents,filename,received_on,stored_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(digest) DO NOTHING`)
    .bind(digest, supplier, details.reference, details.invoiceDate, details.dueDate, details.dueBasis, details.currency, details.amountCents,
      fileName(request.headers.get("x-invoice-filename")), receivedOn, now.getTime()).run();
  return { status: complete(details) ? "recorded" : "review" };
}

export async function saveInvoiceMailboxCheck(db, input, now = new Date()) {
  if (input?.mailbox !== MAILBOX || !validDate(input.coverageStart) || input.coverageStart > sydneyDate(now) ||
    ![input.pending, input.unverified].every(value => Number.isSafeInteger(value) && value >= 0 && value <= 10_000)) {
    throw new HttpError("A valid BMC mailbox check is required.");
  }
  await db.prepare(`INSERT INTO green_invoice_mailbox (id,checked_at,coverage_start,pending,unverified) VALUES (1,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET checked_at=excluded.checked_at,coverage_start=excluded.coverage_start,
    pending=excluded.pending,unverified=excluded.unverified`).bind(now.getTime(), input.coverageStart, input.pending, input.unverified).run();
  return { status: "checked" };
}

export async function getInvoicePdf(env, id, headers) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new HttpError("This invoice could not be found.", 404);
  const row = await env.DB.prepare("SELECT filename FROM green_supplier_invoices WHERE digest = ?").bind(id).first();
  if (!row) throw new HttpError("This invoice could not be found.", 404);
  const object = await env.INVOICE_PDFS?.get("invoice/" + id);
  if (!object) throw new HttpError("This invoice file is unavailable.", 404);
  return new Response(object.body, { headers: { ...headers, "Content-Type": "application/pdf",
    "Content-Disposition": 'attachment; filename="' + fileName(row.filename) + '"', "Content-Length": String(object.size) } });
}

function oldestMonth(today) {
  const date = new Date(today.slice(0, 7) + "-01T00:00:00Z");
  date.setUTCMonth(date.getUTCMonth() - 12);
  return date.toISOString().slice(0, 10);
}

function monthlyInvoiceAmounts(invoices, plannedPayments) {
  const months = {};
  const month = date => months[date.slice(0, 7)] ??= { verifiedCents: {}, orderPlanCents: null };
  for (const row of invoices) {
    const totals = month(row.dueDate).verifiedCents;
    totals[row.currency] = (totals[row.currency] || 0) + row.amountCents;
  }
  for (const row of plannedPayments) {
    if (!row.dueDate) continue;
    const entry = month(row.dueDate);
    entry.orderPlanCents = (entry.orderPlanCents || 0) + Math.round(row.value * 100);
  }
  return months;
}

export function invoiceCalendar(rows, purchases, today) {
  const byReference = new Map();
  const review = [];
  for (const row of rows) {
    if (!row.reference) { review.push(row); continue; }
    const key = referenceKey(row);
    if (!byReference.has(key)) byReference.set(key, []);
    byReference.get(key).push(row);
  }
  const invoices = [];
  for (const versions of byReference.values()) {
    const usable = versions.filter(complete);
    const values = new Set(usable.map(row => JSON.stringify([row.dueDate, row.amountCents, row.currency])));
    if (values.size === 1) invoices.push(usable[0]);
    else review.push(...versions.map(row => ({ ...row, conflict: values.size > 1 })));
  }
  const floor = oldestMonth(today);
  const confirmedReferences = new Set(invoices.map(referenceKey));
  const sheetReferences = new Set();
  const plannedPayments = (purchases?.events || []).flatMap(event => {
    const supplier = supplierForPlan(event.supplier, event.coffee);
    if (!supplier || event.kind !== "ordered" || !validDate(event.date) || event.date < floor ||
      !validDate(event.dueDate) || !Number.isFinite(event.value) || event.value < 0 || !event.coffee) return [];
    const reference = planReference(supplier, event.invoice);
    const identity = reference && supplier + ":" + reference;
    if (identity && confirmedReferences.has(identity)) return [];
    const duplicate = identity && JSON.stringify([identity, event.dueDate, event.value]);
    if (duplicate && sheetReferences.has(duplicate)) return [];
    if (duplicate) sheetReferences.add(duplicate);
    return [{ supplier, orderDate: event.date, dueDate: event.dueDate >= event.date ? event.dueDate : null,
      reference: reference || event.invoice, coffee: event.coffee, value: event.value }];
  });
  const supplierShipments = purchases?.contracts?.supplierShipments ?? purchases?.contracts;
  const contracts = (supplierShipments?.records || []).flatMap(contract => {
    const supplier = supplierForPlan(contract.supplier);
    return supplier && contract.through >= floor ? [{ ...contract, supplier }] : [];
  });
  return {
    today, suppliers: Object.fromEntries(Object.entries(invoiceSuppliers).map(([key, entry]) => [key, entry.label])),
    invoices: invoices.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.supplier.localeCompare(b.supplier)), review,
    contracts, contractSources: supplierShipments?.sources || [], plannedPayments,
    monthly: monthlyInvoiceAmounts(invoices, plannedPayments),
    purchaseSource: purchases?.sourceUrl ?? null,
  };
}

export async function readInvoiceCalendar(db, purchases, now = new Date()) {
  const today = sydneyDate(now);
  try {
    const floor = oldestMonth(today);
    const [invoices, mailbox] = await Promise.all([
      db.prepare(`SELECT digest AS id, supplier, reference, invoice_date AS invoiceDate, due_date AS dueDate, due_basis AS dueBasis,
        currency, amount_cents AS amountCents, received_on AS receivedOn FROM green_supplier_invoices
        WHERE received_on >= ? OR due_date >= ? ORDER BY received_on DESC, digest LIMIT 1501`).bind(floor, floor).all(),
      db.prepare("SELECT checked_at AS checkedAt, coverage_start AS coverageStart, pending, unverified FROM green_invoice_mailbox WHERE id = 1").first(),
    ]);
    const archive = invoiceCalendar(invoices.results.slice(0, 1500), purchases, today);
    return { ...archive, truncated: invoices.results.length > 1500, mailbox: mailbox ? {
      ...mailbox, checkedAt: new Date(mailbox.checkedAt).toISOString(),
      status: now.getTime() - mailbox.checkedAt > 2 * 3600_000 ? "stale" : mailbox.pending ? "backfilling" : "current",
    } : { status: "disconnected" } };
  } catch {
    return { ...invoiceCalendar([], purchases, today), mailbox: { status: "unavailable" } };
  }
}
