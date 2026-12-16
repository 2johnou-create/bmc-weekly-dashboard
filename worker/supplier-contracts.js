import { parseWorkbookSheet } from "./demand.js";
import { validDate } from "./metrics.js";

const monthNames = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const suppliers = ["Volcafe", "IAC"];

export function shipmentWindow(value) {
  if (typeof value !== "string") return null;
  const label = value.trim();
  if (validDate(label)) return { from: label, through: label };
  const exact = label.match(/^(\d{1,2})[- ]([a-z]{3})[- ](20\d{2}|\d{2})$/i);
  const monthOf = (name, year) => {
    const index = monthNames.indexOf(name.toLowerCase());
    return index < 0 ? null : (year.length === 2 ? "20" + year : year) + "-" + String(index + 1).padStart(2, "0");
  };
  if (exact) {
    const month = monthOf(exact[2], exact[3]);
    const date = month + "-" + exact[1].padStart(2, "0");
    return validDate(date) ? { from: date, through: date } : null;
  }
  const sameYear = label.match(/^([a-z]{3})\s*[-–]\s*([a-z]{3})[- ]?(20\d{2}|\d{2})$/i);
  const range = sameYear ? [null, sameYear[1], sameYear[3], sameYear[2], sameYear[3]] :
    label.match(/^([a-z]{3})[- ]?(20\d{2}|\d{2})(?:\s*(?:to|[-–])\s*([a-z]{3})[- ]?(20\d{2}|\d{2}))?$/i);
  if (!range) return null;
  const first = monthOf(range[1], range[2]), last = range[3] ? monthOf(range[3], range[4]) : first;
  if (!first || !last || first > last) return null;
  const end = new Date(Date.UTC(Number(last.slice(0, 4)), Number(last.slice(5, 7)), 0));
  return { from: first + "-01", through: end.toISOString().slice(0, 10) };
}

function sourceDate(label) {
  const part = label.match(/\b(\d{1,2})\/(\d{1,2})\/(20\d{2})$/);
  const date = part && part[3] + "-" + part[2].padStart(2, "0") + "-" + part[1].padStart(2, "0");
  return validDate(date) ? date : null;
}

function rowRecord(supplier, id, grade, kg, shipment) {
  const window = shipmentWindow(shipment);
  if (typeof id !== "string" || !/^[\w.-]{1,30}$/.test(id) || typeof grade !== "string" || !grade.trim() || grade.length > 160
    || !Number.isFinite(kg) || kg <= 0 || kg > 1_000_000 || !window) return null;
  return { supplier, id, grade: grade.trim(), kg, ...window };
}

function readStructured(sheet, supplier, row, lastRow) {
  const cell = (col, r) => sheet.cells.get(col + r)?.value?.trim() || "";
  const header = [row + 1, row + 2].find(r => /^(S\.Ctr\.|Contract no\.)$/i.test(cell("B", r)) &&
    /^Grade$/i.test(cell("G", r)) && /^Remaining quantity \(kg\)$/i.test(cell("K", r)) && /^Shipment$/i.test(cell("L", r)));
  if (!header) return null;
  const records = [];
  let skipped = 0;
  for (let r = header + 1; r <= Math.min(header + 120, lastRow); r++) {
    const id = cell("B", r).replace(/^(\d+)\.0+$/, "$1"), grade = cell("G", r);
    if (!id && !grade) break;
    const bags = Number(cell("I", r)), bagKg = Number(cell("J", r)), kg = Number(cell("K", r));
    if (kg === 0 && bags === 0 && cell("K", r)) continue;
    let label = cell("L", r);
    const format = sheet.formats.get("L" + r)?.numberFormat;
    if (/^\d{5}(?:\.0+)?$/.test(label) && /mmm/i.test(format || "")) {
      const day = new Date((sheet.date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30)) + Number(label) * 86_400_000);
      const display = format.replace(/["\\\s]/g, "").toLowerCase();
      const displayedYear = /^mmm-?d{1,2}$/.test(display) ? 2000 + day.getUTCDate() : day.getUTCFullYear();
      const month = monthNames[day.getUTCMonth()] + "-" + displayedYear;
      label = /d/.test(display) && /y/.test(display) ? day.toISOString().slice(0, 10) : month;
    }
    const record = rowRecord(supplier, id, grade, kg, label);
    if (!record || !cell("I", r) || !cell("J", r) || !Number.isSafeInteger(bags) || bags <= 0 || bagKg <= 0 ||
      Math.abs(kg - bags * bagKg) > 0.01 || records.some(entry => entry.id === id)) { skipped++; continue; }
    records.push(record);
  }
  return { records, skipped };
}

function readConfirmedBookings(sheet) {
  const cell = (col, row) => sheet.cells.get(col + row)?.value?.trim() || "";
  const anchors = [...sheet.cells].filter(([ref, item]) => /^A\d+$/.test(ref) && item.value?.trim() === "Confirmed supplier bookings");
  if (anchors.length !== 1) return [];
  const heading = Number(anchors[0][0].slice(1)) + 1;
  const headers = ["Supplier", "Contract no.", "Contract date", "Grade", "Bags", "Kg per bag", "Contract kg", "Shipment", "AUD/kg", "Cropster lot", "Forecast basis", "Source"];
  if (!headers.every((name, index) => cell(String.fromCharCode(65 + index), heading) === name)) return [];
  const records = [];
  const duplicates = new Set();
  for (let row = heading + 1; row <= heading + 100 && cell("A", row); row++) {
    const supplier = cell("A", row), id = cell("B", row), pricePerKg = Number(cell("I", row));
    const bags = Number(cell("E", row)), bagKg = Number(cell("F", row)), kg = Number(cell("G", row));
    const lotId = cell("J", row), basis = cell("K", row);
    if (!suppliers.includes(supplier) || !["Future booking", "Cropster balance", "Unassigned"].includes(basis) ||
      !Number.isSafeInteger(bags) || bags < 1 || bagKg < 1 || Math.abs(kg - bags * bagKg) > 0.01 ||
      !Number.isFinite(pricePerKg) || pricePerKg <= 0 || (basis === "Cropster balance" && !/^PG-\d+$/.test(lotId))) continue;
    const record = rowRecord(supplier, id, cell("D", row), kg, cell("H", row));
    if (!record) continue;
    if (records.some(item => item.supplier === supplier && item.id === id)) duplicates.add(supplier + ":" + id);
    records.push({ ...record, basis, pricePerKg, ...(lotId ? { lotId } : {}) });
  }
  return records.filter(record => !duplicates.has(record.supplier + ":" + record.id));
}

export async function readSupplierContracts(bytes, verifiedImage = null) {
  const empty = () => ({ records: [], sources: suppliers.map(name => ({ name, asOf: null, status: "unavailable" })) });
  try {
    const sheet = parseWorkbookSheet(bytes, 0, "CONTRACTS", { styles: true, drawings: true });
    const result = { records: [], sources: [] };
    const anchors = [...sheet.cells].flatMap(([ref, cell]) => {
      const match = /^A(\d+)$/.exec(ref);
      const name = suppliers.find(supplier => cell.value?.trim().toLowerCase().startsWith(supplier.toLowerCase() + " updated "));
      return match && name ? [{ name, row: Number(match[1]), asOf: sourceDate(cell.value.trim()) }] : [];
    });
    for (const name of suppliers) {
      const matches = anchors.filter(anchor => anchor.name === name);
      if (matches.length !== 1 || !matches[0].asOf) {
        result.sources.push({ name, asOf: null, status: "unavailable" });
        continue;
      }
      const { row, asOf } = matches[0];
      const next = Math.min(...anchors.filter(anchor => anchor.row > row).map(anchor => anchor.row));
      const structured = readStructured(sheet, name, row, next - 1);
      if (structured) {
        result.records.push(...structured.records);
        result.sources.push({ name, asOf, status: structured.skipped ? "partial" : "read", skipped: structured.skipped });
        continue;
      }
      let snapshot;
      if (name === "Volcafe" && verifiedImage) {
        try { snapshot = JSON.parse(verifiedImage); } catch { /* Image needs a verified transcription. */ }
      }
      const image = name === "Volcafe" ? sheet.imageAtRow(row + 1) : null;
      const sha = image && snapshot?.asOf === asOf ? [...new Uint8Array(await crypto.subtle.digest("SHA-256", image))]
        .map(byte => byte.toString(16).padStart(2, "0")).join("") : null;
      const rows = sha && sha === snapshot.sha256 && Array.isArray(snapshot.rows) && snapshot.rows.length <= 100
        ? snapshot.rows.map(entry => Array.isArray(entry) ? rowRecord(name, ...entry) : null) : [];
      const verified = rows.length > 0 && rows.every(Boolean) && new Set(rows.map(entry => entry.id)).size === rows.length;
      if (verified) result.records.push(...rows);
      const unreconciledKg = verified && Number.isFinite(snapshot.reportedTotalKg)
        ? Math.abs(snapshot.reportedTotalKg - rows.reduce((sum, item) => sum + item.kg, 0)) : 0;
      result.sources.push({ name, asOf, status: verified ? "verified-image" : image ? "image-needs-review" : "unavailable", ...(unreconciledKg ? { unreconciledKg } : {}) });
    }
    const bookings = readConfirmedBookings(sheet);
    const amended = new Set(bookings.map(item => item.supplier + ":" + item.id));
    result.records = [...result.records.filter(item => !amended.has(item.supplier + ":" + item.id)), ...bookings];
    if (bookings.length) result.sources.push({ name:"Confirmed supplier bookings", status:"read", bookingCount:bookings.length });
    return result;
  } catch { return empty(); }
}
