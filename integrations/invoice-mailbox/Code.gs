const INVOICE_MAILBOX = 'roaster@blackmarketroasters.com.au';
const INVOICE_SITE = 'https://bmc-weekly-dashboard.misty-jelly-1931.chatgpt.site/api/green-invoices/';
const INVOICE_DOMAINS = [
  'volcafe.com', 'volcafe.au', 'coficom.com.au',
  'nkg.coffee', 'interamericancoffee.com.au',
  'list-beisler.de', 'list-beisler.coffee', 'list-beisler.us'
];
const INVOICE_DAY = 86400000;
const INVOICE_PAGE = 12;
const INVOICE_MAX_BYTES = 4 * 1024 * 1024;
const INVOICE_FOREIGN = /\b(?:29\s*coffee|29coffeeroasters)\b/i;
const INVOICE_PAGE_KEY = 'invoice_window';
const INVOICE_CHECK_KEY = 'invoice_anchor';
const INVOICE_COVERAGE_KEY = 'invoice_coverage';
const INVOICE_SEEN = 'invoice_message_';

function invoiceProperties_() {
  const profile = Gmail.Users.getProfile('me', { fields: 'emailAddress' });
  if (String(profile.emailAddress).toLowerCase() !== INVOICE_MAILBOX) {
    throw new Error('Switch to the BMC Roaster Google account.');
  }
  const properties = PropertiesService.getScriptProperties();
  const token = properties.getProperty('GREEN_INVOICE_READER_TOKEN');
  if (!/^[a-zA-Z0-9_-]{40,128}$/.test(token || '')) throw new Error('Set the private invoice intake token.');
  return { properties, token };
}

function invoiceSearch_(window) {
  const supplierQuery = INVOICE_DOMAINS.map(domain => 'from:' + domain).join(' ');
  return 'deliveredto:' + INVOICE_MAILBOX + ' {' + supplierQuery + '} filename:pdf ' +
    '-in:spam -in:trash -{"29 coffee" "29coffeeroasters"} after:' + Math.floor(window.start / 1000) +
    ' before:' + Math.ceil(window.end / 1000);
}

function invoiceDate_(timestamp) {
  return Utilities.formatDate(new Date(Number(timestamp)), 'Australia/Sydney', 'yyyy-MM-dd');
}

function invoiceHeader_(message, name) {
  return (message.payload.headers || []).filter(header => header.name.toLowerCase() === name).map(header => header.value).join(', ');
}

function invoiceAddresses_(header) {
  return String(header).toLowerCase().match(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+/g) || [];
}

function invoicePdfParts_(part) {
  return [
    ...(part.mimeType === 'application/pdf' && /\.pdf$/i.test(part.filename || '') && part.body ? [part] : []),
    ...(part.parts || []).flatMap(invoicePdfParts_),
  ];
}

function invoiceResponse_(path, token, options) {
  const response = UrlFetchApp.fetch(INVOICE_SITE + path, {
    method: 'post', followRedirects: false, muteHttpExceptions: true,
    ...options, headers: { ...options.headers, Authorization: 'Bearer ' + token },
  });
  if (response.getResponseCode() !== 200) throw new Error('The dashboard invoice intake returned HTTP ' + response.getResponseCode() + '.');
  try { return JSON.parse(response.getContentText()); }
  catch (_) { throw new Error('The dashboard invoice intake returned an invalid response.'); }
}

function processInvoiceMessage_(id, token, now) {
  const message = Gmail.Users.Messages.get('me', id, { format: 'full', fields: 'internalDate,payload' });
  const senders = invoiceAddresses_(invoiceHeader_(message, 'from'));
  const subject = invoiceHeader_(message, 'subject');
  const targets = invoiceHeader_(message, 'to') + ' ' + invoiceHeader_(message, 'delivered-to');
  if (senders.length !== 1 || !INVOICE_DOMAINS.includes(senders[0].split('@')[1]) ||
    !invoiceAddresses_(targets).includes(INVOICE_MAILBOX) || INVOICE_FOREIGN.test(subject + ' ' + targets)) return 0;
  const received = Number(message.internalDate);
  if (!Number.isFinite(received) || received > now) return 0;

  let unverified = 0;
  for (const part of invoicePdfParts_(message.payload)) {
    const filename = part.filename;
    if (INVOICE_FOREIGN.test(filename) || /pro[ -]?forma|(?:credit|delivery)\s*note|statement|contract|order confirmation/i.test(filename)) continue;
    if (!/inv(?:oice|si)|rechnung|tax[\s_-]*inv|^si\d{6,}|^u1[-_]\d+/i.test(filename) &&
      !/\b(?:tax\s+)?invoice\b|\binv[\s-]*si\d+/i.test(subject)) continue;
    if (Number(part.body.size) > INVOICE_MAX_BYTES) { unverified++; continue; }
    const data = part.body.attachmentId
      ? Gmail.Users.Messages.Attachments.get('me', message.id || id, part.body.attachmentId).data
      : part.body.data;
    if (!data) { unverified++; continue; }
    const bytes = Utilities.base64DecodeWebSafe(data);
    if (bytes.length > INVOICE_MAX_BYTES) { unverified++; continue; }
    const result = invoiceResponse_('intake', token, {
      contentType: 'application/pdf', payload: bytes,
      headers: { 'X-Invoice-Mailbox': INVOICE_MAILBOX, 'X-Invoice-Sender': senders[0],
        'X-Invoice-Received': invoiceDate_(received), 'X-Invoice-Filename': encodeURIComponent(filename.slice(0, 150)) },
    });
    if (!['recorded', 'review', 'duplicate', 'unverified'].includes(result.status)) throw new Error('The invoice receipt could not be verified.');
    if (result.status === 'unverified') unverified++;
  }
  return unverified;
}

function scanBmcGreenInvoices() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return { status: 'already-running' };
  try {
    const { properties, token } = invoiceProperties_();
    const now = Date.now();
    const entries = properties.getProperties();
    const coverage = Number(entries[INVOICE_COVERAGE_KEY] || (now - 180 * INVOICE_DAY));
    const lastCheck = Number(entries[INVOICE_CHECK_KEY] || 0);
    const window = entries[INVOICE_PAGE_KEY] ? JSON.parse(entries[INVOICE_PAGE_KEY]) :
      { start: Math.max(coverage, lastCheck - 3 * INVOICE_DAY), end: now };
    let unverified = 0;
    const seen = new Set();
    for (const name of Object.keys(entries)) {
      if (!name.startsWith(INVOICE_SEEN)) continue;
      const [when, count] = entries[name].split(':').map(Number);
      if (when < now - 190 * INVOICE_DAY) properties.deleteProperty(name);
      else { seen.add(name); unverified += count; }
    }
    properties.setProperty(INVOICE_COVERAGE_KEY, String(coverage));
    for (let pageNumber = 0; pageNumber < 6; pageNumber++) {
      const page = Gmail.Users.Messages.list('me', {
        q: invoiceSearch_(window), maxResults: INVOICE_PAGE, pageToken: window.cursor,
        includeSpamTrash: false, fields: 'messages(id),nextPageToken',
      });
      for (const message of page.messages || []) {
        const key = INVOICE_SEEN + message.id;
        if (seen.has(key)) continue;
        const count = processInvoiceMessage_(message.id, token, now);
        properties.setProperty(key, now + ':' + count);
        seen.add(key);
        unverified += count;
      }
      window.cursor = page.nextPageToken;
      if (!window.cursor) break;
      properties.setProperty(INVOICE_PAGE_KEY, JSON.stringify(window));
      if (Date.now() - now > 175000) break;
    }
    const result = invoiceResponse_('mailbox', token, {
      contentType: 'application/json',
      payload: JSON.stringify({ mailbox: INVOICE_MAILBOX, coverageStart: invoiceDate_(coverage),
        pending: window.cursor ? 1 : 0, unverified }),
    });
    if (result.status !== 'checked') throw new Error('The dashboard did not record the invoice mailbox check.');
    if (!window.cursor) {
      properties.setProperty(INVOICE_CHECK_KEY, String(window.end));
      properties.deleteProperty(INVOICE_PAGE_KEY);
    }
    return { status: window.cursor ? 'backfilling' : 'current', unverified };
  } finally { lock.releaseLock(); }
}

function installBmcGreenInvoiceReader() {
  const status = scanBmcGreenInvoices();
  const triggers = ScriptApp.getProjectTriggers().filter(trigger => trigger.getHandlerFunction() === 'scanBmcGreenInvoices');
  if (!triggers.length) ScriptApp.newTrigger('scanBmcGreenInvoices').timeBased().everyHours(1).create();
  for (const duplicate of triggers.slice(1)) ScriptApp.deleteTrigger(duplicate);
  return status;
}
