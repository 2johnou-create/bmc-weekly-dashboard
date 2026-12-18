import { addDays, validDate } from "./metrics.js";

export const invoiceSuppliers = {
  volcafe: { label: "Volcafe / Coficom", issuer: /\b(?:volcafe|cofi[ -]?com)\b/i, domains: ["volcafe.com", "volcafe.au", "coficom.com.au"] },
  iac: { label: "InterAmerican / IAC", issuer: /\b(?:inter[ -]?american|neumann kaffee|iac)\b/i, domains: ["nkg.coffee", "interamericancoffee.com.au"] },
  list: { label: "List & Beisler", issuer: /\blist\s*(?:[+&-]|and|und|\s)\s*beisler\b/i, domains: ["list-beisler.de", "list-beisler.coffee", "list-beisler.us"] },
};

export function supplierForPlan(supplier, coffee = "") {
  if (/^(volcafe|cofi[ -]?com)\b/i.test(supplier)) return "volcafe";
  if (/^(inter[ -]?america[n]?|iac|nkg)\b/i.test(supplier)) return "iac";
  if (invoiceSuppliers.list.issuer.test(supplier) || /^others$/i.test(supplier) && /^ls\b/i.test(coffee)) return "list";
  return null;
}

export function supplierForSender(sender) {
  const match = typeof sender === "string" && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@([a-z0-9.-]+)$/i.exec(sender);
  if (!match) return null;
  return Object.keys(invoiceSuppliers).find(key => invoiceSuppliers[key].domains.includes(match[1].toLowerCase())) ?? null;
}

const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const dateValue = "(20\\d{2}-\\d{2}-\\d{2}|\\d{1,2}[/.\\-]\\d{1,2}[/.\\-](?:20\\d{2}|\\d{2})(?!\\d)|\\d{1,2}[ -][a-z]{3,9}[ ,\\-]+20\\d{2})";
const referenceValue = "([a-z0-9][a-z0-9./-]{2,39})";
const currencyValue = "(AUD|NZD|USD|EUR|GBP|A\\$|US\\$|NZ\\$|€|£)";
const numberValue = "((?:\\d{1,3}(?:,\\d{3})+|\\d+)[.,]\\d{2})\\b";
const company = /\bblack\s+market\s+(?:coffee|roasters?)\b|\broaster@blackmarketroasters\.com\.au\b/i;
export const unrelatedBusiness = /\b(?:29\s*coffee|29coffeeroasters)\b/i;
const notInvoice = /^(?:(?:tax\s+)?credit\s+note|pro[ -]?forma\s+invoice|(?:customer\s+|account\s+)?statement(?:\s+of\s+account)?|(?:green coffee\s+)?(?:sales|purchase)\s+contract|order\s+confirmation)\b/im;

function one(values) {
  const unique = [...new Set(values.filter(value => value !== null))];
  return unique.length === 1 ? unique[0] : null;
}

function parseInvoiceDate(input) {
  if (validDate(input)) return input;
  const parts = input.match(/^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2}|20\d{2})$/);
  const written = input.match(/^(\d{1,2})[ -]([a-z]{3,9})[ ,\-]+(20\d{2})$/i);
  const month = parts ? Number(parts[2]) : written ? months.indexOf(written[2].slice(0, 3).toLowerCase()) + 1 : null;
  if (month === null || month < 1 || month > 12) return null;
  const year = (parts || written)[3];
  const date = (year.length === 2 ? "20" + year : year) + "-" + String(month).padStart(2, "0") + "-" + (parts || written)[1].padStart(2, "0");
  return validDate(date) ? date : null;
}

function fieldMatches(text, label, field) {
  return [...text.matchAll(new RegExp("(?<![a-z])(?:" + label + ")[ \\t]*(?:[:#][ \\t]*)?(?:\\n[ \\t]*)?" + field, "gi"))];
}

function taggedCurrency(input) {
  const value = input.toUpperCase();
  return { "A$": "AUD", "US$": "USD", "NZ$": "NZD", "€": "EUR", "£": "GBP" }[value] || value;
}

function parseCents(input) {
  const value = input.includes(".") ? input.replace(/,/g, "") : input.replace(",", ".");
  const cents = Math.round(Number(value) * 100);
  return Number.isSafeInteger(cents) && cents > 0 && cents <= 10_000_000_000 ? cents : null;
}

export function invoiceFields(rawText, supplier) {
  if (!Object.hasOwn(invoiceSuppliers, supplier) || typeof rawText !== "string") return null;
  const text = rawText.normalize("NFKC").replace(/\r/g, "\n").replace(/[^\S\n]+/g, " ")
    .replace(/[‐‑‒–−]/g, "-").split("\n").map(line => line.trim()).join("\n");
  if (!company.test(text) || unrelatedBusiness.test(text) || !invoiceSuppliers[supplier].issuer.test(text) ||
    !/\b(?:tax invoice|commercial invoice|invoice\s*(?:no\.?\b|number\b|#|date\b))|^invoice\s*$/im.test(text) ||
    notInvoice.test(text) || /\bpro[ -]?forma invoice\b/i.test(text) ||
    !/\b(?:green coffee|green beans|arabica|robusta|brazil|brasil|colombia|honduras|ethiopia|peru|sidamo|png|indonesia|uganda|decaf|kunjin|laos|costa rica|guatemala|kenya)\b/i.test(text)) return null;

  const reference = one(fieldMatches(text, "(?:tax )?(?:invoice|inv\\.?)[ \\t]*(?:no\\.?|number|ref(?:erence)?|#)", referenceValue)
    .map(match => match[1].toUpperCase().replace(/[.\/-]+$/, ""))
    .filter(value => /^[-A-Z0-9./]*\d[-A-Z0-9./]*$/.test(value)));
  const invoiceDate = one(fieldMatches(text, "(?:invoice|issue) date|date of issue", dateValue).map(match => parseInvoiceDate(match[1])));
  const dueMatches = fieldMatches(text, "(?:payment )?due date|due on|pay(?:ment)? by|date due", dateValue);
  const explicitDue = one(dueMatches.map(match => parseInvoiceDate(match[1])));
  const terms = one([...text.matchAll(/\b(?:net\s+(\d{1,3})\s*(?:days?)?|(?:within\s+)?(\d{1,3})\s*days?\s+(?:from|after)\s+(?:the\s+)?(?:invoice date|date of invoice))\b/gi)]
    .map(match => Number(match[1] || match[2])).filter(days => days > 0 && days <= 365));
  const dueDate = explicitDue && (!invoiceDate || explicitDue >= invoiceDate) ? explicitDue :
    !dueMatches.length && invoiceDate && terms ? addDays(invoiceDate, terms) : null;

  const totalPattern = "(?:" + currencyValue + "[ \\t]*)?\\$?[ \\t]*" + numberValue + "(?:[ \\t]*" + currencyValue + ")?";
  const strongTotals = fieldMatches(text, "grand total|total (?:amount )?(?:due|payable|incl(?:usive)?\\.? (?:of )?gst)|(?:amount|balance) due|invoice total|total invoice (?:value|amount)", totalPattern);
  const namedTotals = strongTotals.length ? strongTotals : fieldMatches(text, "^total(?: amount)?", totalPattern);
  // IAC prints a standalone currency/amount immediately before the final rule and payment block.
  const iacPayable = supplier === "iac" ? [
    ...text.matchAll(new RegExp("^" + currencyValue + "[ \\t]+" + numberValue + "[ \\t]*\\n[=]{4,}\\n(?:[^\\n]+\\n){0,3}Payment(?: due date)?:", "gim"))
  ] : [];
  const totals = namedTotals.length ? namedTotals : iacPayable;
  const amountCents = one(totals.map(match => parseCents(match[2])));
  const currency = one(totals.flatMap(match => [match[1], match[3]]).filter(Boolean).map(taggedCurrency)) ||
    (!totals.some(match => match[1] || match[3]) && one([...text.matchAll(/(?:\b(?:currency|curr\.)\s*[:=]?\s*|\bpayments?\s+in\s+)(AUD|NZD|USD|EUR|GBP)\b/gi)].map(match => taggedCurrency(match[1]))) || null);
  return { reference, invoiceDate, dueDate, dueBasis: dueDate ? explicitDue ? "invoice" : "terms" : null, amountCents, currency };
}
