/**
 * Sydney Harbour Runners merchandise pre-order backend.
 *
 * Bound to the club's order Google Sheet and deployed as a web app
 * (Execute as: me, Access: Anyone). See README.md in this folder.
 *
 * The site POSTs `Content-Type: text/plain;charset=utf-8` with a JSON body:
 *   { name, email, phone, payMethod: "transfer"|"in_person",
 *     items: [{ sku, size, qty }], website }
 * and receives { ok: true, orderId, total } or { ok: false, error }.
 *
 * Pure helpers (validation, totals, IDs, email rendering) come first and do
 * not touch any Apps Script service, so they can be tested outside Google.
 */

var TIMEZONE = 'Australia/Sydney';

var SHEET_ORDERS = 'Orders';
var SHEET_PRODUCTS = 'Products';
var SHEET_CONFIG = 'Config';
var SHEET_SUMMARY = 'Summary';

var ORDER_HEADERS = ['Order ID', 'Timestamp', 'Round', 'Name', 'Email', 'Phone', 'Items',
  'Items JSON', 'Total', 'Pay method', 'Status', 'Notes'];
var ORDER_COL = {
  id: 1, timestamp: 2, round: 3, name: 4, email: 5, phone: 6, items: 7,
  itemsJson: 8, total: 9, payMethod: 10, status: 11, notes: 12
};
var PRODUCT_HEADERS = ['sku', 'name', 'price', 'sizes', 'active'];
var CONFIG_HEADERS = ['Setting', 'Value', 'Notes'];
var SUMMARY_HEADERS = ['sku', 'size', 'name', 'Paid qty'];

var ORDER_STATUSES = ['Unpaid', 'Paid', 'Ordered', 'Collected', 'Cancelled'];
var PAY_METHODS = ['transfer', 'in_person'];
var ORDER_ID_PREFIX = 'SHR-';

var MAX_QTY = 10;
var MAX_LINES = 20;
var MAX_BODY_CHARS = 10000;
var RATE_LIMIT_MAX = 3;
var RATE_LIMIT_WINDOW_SECONDS = 600;
var LOCK_WAIT_MS = 30000;

var CLUB_NAME = 'Sydney Harbour Runners';

// Placeholder values only. The club replaces these in the Sheet after setup().
var PRODUCT_SEED = [
  ['shirt', 'SHR Shirt', 45, 'XS,S,M,L,XL,XXL', true],
  ['singlet', 'SHR Singlet', 35, 'XS,S,M,L,XL,XXL', true],
  ['hat', 'SHR Hat', 30, 'One size', true],
  ['socks', 'SHR Socks', 15, 'One size', true]
];

var CONFIG_SEED = [
  ['round', 'Summer 2027', 'Name of the current pre-order round. Saved on every order. Match _data/merch.yml.'],
  ['open', true, 'TRUE accepts orders, FALSE rejects them.'],
  ['closes', '2027-01-20', 'Last day to order and pay (Sydney time). Orders are accepted until the end of this day.'],
  ['club email', 'shr-merch@example.org', 'PLACEHOLDER. Gets a copy of every order; members reply to this address.'],
  ['account name', 'PLACEHOLDER Example Club Account', 'PLACEHOLDER bank account name.'],
  ['BSB', '000-000', 'PLACEHOLDER BSB.'],
  ['account', '00000000', 'PLACEHOLDER account number.'],
  ['PayID', 'payments@example.org', 'PLACEHOLDER PayID.'],
  ['collection info', 'PLACEHOLDER: Orders are collected at a Tuesday run once they arrive. We will email you when your order is ready.', 'Shown in every order email.']
];

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function normalizeKey(key) {
  return String(key == null ? '' : key).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function parseBool(value) {
  if (value === true) return true;
  if (value === false || value == null) return false;
  if (typeof value === 'number') return value !== 0;
  return /^(true|yes|y|1)$/i.test(String(value).trim());
}

function isValidYmd(ymd) {
  if (typeof ymd !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return false;
  var parts = ymd.split('-').map(Number);
  var d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  return d.getUTCFullYear() === parts[0] && d.getUTCMonth() === parts[1] - 1 && d.getUTCDate() === parts[2];
}

/**
 * Turns Config tab rows ([Setting, Value, ...]) into a config object.
 * `dateToYmd` converts Date cells (Sheets parses typed dates) to YYYY-MM-DD.
 */
function parseConfig(rows, dateToYmd) {
  var raw = {};
  (rows || []).forEach(function (row) {
    var key = normalizeKey(row[0]);
    if (key) raw[key] = row[1];
  });
  var closes = raw.closes;
  if (closes instanceof Date || Object.prototype.toString.call(closes) === '[object Date]') {
    closes = dateToYmd(closes);
  }
  closes = closes == null ? '' : String(closes).trim();
  var dmy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(closes);
  if (dmy) closes = dmy[3] + '-' + ('0' + dmy[2]).slice(-2) + '-' + ('0' + dmy[1]).slice(-2);
  function str(key) { return raw[key] == null ? '' : String(raw[key]).trim(); }
  return {
    round: str('round'),
    open: parseBool(raw.open),
    closes: closes,
    clubEmail: str('club_email'),
    accountName: str('account_name'),
    bsb: str('bsb'),
    account: str('account'),
    payId: str('payid'),
    collectionInfo: str('collection_info')
  };
}

/** Turns Products tab rows ([sku, name, price, sizes, active]) into a map keyed by sku. */
function parseProducts(rows) {
  var products = {};
  (rows || []).forEach(function (row) {
    var sku = String(row[0] == null ? '' : row[0]).trim();
    if (!sku) return;
    var price = Number(row[2]);
    var validPrice = row[2] !== '' && row[2] != null && isFinite(price) && price >= 0;
    var sizes = String(row[3] == null ? '' : row[3]).split(',')
      .map(function (s) { return s.trim(); })
      .filter(function (s) { return s; });
    products[sku] = {
      sku: sku,
      name: String(row[1] == null ? '' : row[1]).trim() || sku,
      price: validPrice ? price : 0,
      sizes: sizes,
      active: parseBool(row[4]) && validPrice && sizes.length > 0
    };
  });
  return products;
}

/** Orders are accepted up to and including the close date (Sydney time). */
function roundStatus(config, todayYmd) {
  if (!config || !config.open || !config.round || !isValidYmd(config.closes)) {
    return { open: false, error: 'Pre-orders are closed at the moment.' };
  }
  if (todayYmd > config.closes) {
    return { open: false, error: 'Pre-orders for ' + config.round + ' closed on ' + formatLongDate(config.closes) + '.' };
  }
  return { open: true };
}

function toCents(amount) {
  return Math.round(Number(amount) * 100);
}

function calcTotal(lines) {
  var cents = 0;
  lines.forEach(function (line) { cents += toCents(line.price) * line.qty; });
  return cents / 100;
}

function parseQty(value) {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^\s*\d{1,3}\s*$/.test(value)) return Number(value);
  return NaN;
}

var EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]{2,}$/;
var CONTROL_RE = /[\u0000-\u001f\u007f]/;

/**
 * Validates a parsed request body against the Products and Config tabs.
 * Client-sent prices are ignored; line prices come from `products`.
 * Returns { ok: false, error } or { ok: true, order }.
 */
function validateOrder(payload, products, config, todayYmd) {
  function fail(error) { return { ok: false, error: error }; }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return fail('Invalid request.');

  var honeypot = payload.website;
  if (honeypot != null && String(honeypot).trim() !== '') return fail('Your order could not be submitted.');

  var round = roundStatus(config, todayYmd);
  if (!round.open) return fail(round.error);

  var name = typeof payload.name === 'string' ? payload.name.replace(/\s+/g, ' ').trim() : '';
  if (!name || name.length > 100 || CONTROL_RE.test(name)) return fail('Please enter your name.');

  var email = typeof payload.email === 'string' ? payload.email.trim() : '';
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) return fail('Please enter a valid email address.');

  var phone = typeof payload.phone === 'string' ? payload.phone.trim() : '';
  var phoneDigits = phone.replace(/\D/g, '').length;
  if (!phone || phone.length > 30 || !/^[0-9+()\s.-]+$/.test(phone) || phoneDigits < 8 || phoneDigits > 15) {
    return fail('Please enter a valid phone number.');
  }

  var payMethod = payload.payMethod;
  if (PAY_METHODS.indexOf(payMethod) === -1) return fail('Please choose a payment method.');

  var items = payload.items;
  if (!Array.isArray(items) || items.length === 0) return fail('Your cart is empty.');
  if (items.length > MAX_LINES) return fail('Your order has too many lines.');

  var merged = [];
  var byKey = {};
  for (var i = 0; i < items.length; i++) {
    var item = items[i];
    if (!item || typeof item !== 'object') return fail('Invalid item in your cart.');
    var sku = typeof item.sku === 'string' ? item.sku.trim() : '';
    var product = Object.prototype.hasOwnProperty.call(products, sku) ? products[sku] : null;
    if (!product) return fail('An item in your cart is no longer available. Please refresh the page and try again.');
    if (!product.active) return fail(product.name + ' is no longer available. Please remove it from your cart.');
    var size = typeof item.size === 'string' ? item.size.trim() : '';
    if (product.sizes.indexOf(size) === -1) return fail('Please choose a valid size for ' + product.name + '.');
    var qty = parseQty(item.qty);
    if (!(qty >= 1 && qty <= MAX_QTY)) return fail('Quantity for ' + product.name + ' must be between 1 and ' + MAX_QTY + '.');

    var key = sku + '\u0000' + size;
    if (byKey[key]) {
      byKey[key].qty += qty;
      if (byKey[key].qty > MAX_QTY) {
        return fail('Quantity for ' + product.name + ' (' + size + ') must be between 1 and ' + MAX_QTY + '.');
      }
    } else {
      byKey[key] = { sku: sku, name: product.name, size: size, qty: qty, price: product.price };
      merged.push(byKey[key]);
    }
  }

  merged.forEach(function (line) { line.lineTotal = toCents(line.price) * line.qty / 100; });

  return {
    ok: true,
    order: {
      name: name,
      email: email,
      phone: phone,
      payMethod: payMethod,
      lines: merged,
      total: calcTotal(merged)
    }
  };
}

function formatOrderId(n) {
  var digits = String(n);
  while (digits.length < 4) digits = '0' + digits;
  return ORDER_ID_PREFIX + digits;
}

function parseOrderNumber(id) {
  var m = /^SHR-(\d+)$/.exec(String(id == null ? '' : id).trim());
  return m ? Number(m[1]) : 0;
}

/** Next sequential ID after the highest existing one (gaps and manual rows are tolerated). */
function nextOrderId(existingIds) {
  var max = 0;
  (existingIds || []).forEach(function (id) {
    var n = parseOrderNumber(id);
    if (n > max) max = n;
  });
  return formatOrderId(max + 1);
}

function formatMoney(amount) {
  var cents = toCents(amount);
  var sign = cents < 0 ? '-' : '';
  cents = Math.abs(cents);
  var dollars = Math.floor(cents / 100);
  var rest = cents % 100;
  return sign + '$' + dollars + (rest ? '.' + (rest < 10 ? '0' : '') + rest : '');
}

var DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
var MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August',
  'September', 'October', 'November', 'December'];

/** "2027-01-20" -> "Wednesday 20 January 2027" */
function formatLongDate(ymd) {
  if (!isValidYmd(ymd)) return String(ymd);
  var p = ymd.split('-').map(Number);
  var d = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
  return DAY_NAMES[d.getUTCDay()] + ' ' + p[2] + ' ' + MONTH_NAMES[p[1] - 1] + ' ' + p[0];
}

function formatItemsText(lines) {
  return lines.map(function (l) {
    return l.qty + ' × ' + l.name + ' (' + l.size + ') @ ' + formatMoney(l.price) + ' = ' + formatMoney(l.lineTotal);
  }).join('\n');
}

/**
 * Canonical key order (sku, size, qty, price) so Summary formulas can match
 * "sku":"x","size":"y","qty":N with a regular expression.
 */
function formatItemsJson(lines) {
  return JSON.stringify(lines.map(function (l) {
    return { sku: l.sku, size: l.size, qty: l.qty, price: l.price };
  }));
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Forces Sheets to store user text as text (no formulas, no number parsing). */
function sheetText(value) {
  return "'" + String(value == null ? '' : value);
}

function payMethodLabel(payMethod) {
  return payMethod === 'transfer' ? 'Bank transfer / PayID' : 'In person at a Tuesday run';
}

var EMAIL_STYLE = {
  ink: '#161719',
  blue: '#0c749a',
  paper: '#f7f6f2',
  border: '#ddd9d0',
  font: "'Source Sans 3', Arial, Helvetica, sans-serif",
  heading: "Archivo, Arial, Helvetica, sans-serif"
};

function htmlItemsTable_(lines, total) {
  var s = EMAIL_STYLE;
  var cell = 'padding:8px 10px;border-bottom:1px solid ' + s.border + ';text-align:left;';
  var num = 'padding:8px 10px;border-bottom:1px solid ' + s.border + ';text-align:right;';
  var rows = lines.map(function (l) {
    return '<tr>' +
      '<td style="' + cell + '">' + escapeHtml(l.name) + '</td>' +
      '<td style="' + cell + '">' + escapeHtml(l.size) + '</td>' +
      '<td style="' + num + '">' + escapeHtml(l.qty) + '</td>' +
      '<td style="' + num + '">' + escapeHtml(formatMoney(l.price)) + '</td>' +
      '<td style="' + num + '">' + escapeHtml(formatMoney(l.lineTotal)) + '</td>' +
      '</tr>';
  }).join('');
  return '<table role="presentation" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;border:1px solid ' + s.border + ';background:#ffffff;">' +
    '<thead><tr style="background:' + s.paper + ';">' +
    '<th style="' + cell + '">Item</th><th style="' + cell + '">Size</th>' +
    '<th style="' + num + '">Qty</th><th style="' + num + '">Price</th><th style="' + num + '">Total</th>' +
    '</tr></thead><tbody>' + rows + '</tbody>' +
    '<tfoot><tr><td colspan="4" style="' + num + 'font-weight:bold;">Order total</td>' +
    '<td style="' + num + 'font-weight:bold;">' + escapeHtml(formatMoney(total)) + '</td></tr></tfoot>' +
    '</table>';
}

function htmlWrap_(title, inner) {
  var s = EMAIL_STYLE;
  return '<!DOCTYPE html><html><body style="margin:0;padding:0;background:' + s.paper + ';">' +
    '<div style="max-width:600px;margin:0 auto;padding:24px 16px;font-family:' + s.font + ';font-size:16px;line-height:1.5;color:' + s.ink + ';">' +
    '<p style="margin:0 0 4px;font-family:' + s.heading + ';font-size:13px;letter-spacing:0.08em;text-transform:uppercase;color:' + s.blue + ';">' + escapeHtml(CLUB_NAME) + '</p>' +
    '<h1 style="margin:0 0 16px;font-family:' + s.heading + ';font-size:24px;line-height:1.2;color:' + s.ink + ';">' + escapeHtml(title) + '</h1>' +
    inner +
    '</div></body></html>';
}

function htmlSection_(heading, bodyHtml) {
  var s = EMAIL_STYLE;
  return '<h2 style="margin:24px 0 8px;font-family:' + s.heading + ';font-size:18px;color:' + s.ink + ';">' + escapeHtml(heading) + '</h2>' + bodyHtml;
}

function htmlParagraph_(text) {
  return '<p style="margin:0 0 12px;">' + escapeHtml(text).replace(/\n/g, '<br>') + '</p>';
}

/** Payment instructions as { heading, textLines, html } for the member email. */
function paymentInstructions_(order, orderId, config) {
  var payBy = formatLongDate(config.closes);
  var amount = formatMoney(order.total);
  if (order.payMethod === 'transfer') {
    var details = [
      ['Account name', config.accountName],
      ['BSB', config.bsb],
      ['Account number', config.account],
      ['PayID', config.payId],
      ['Reference', orderId],
      ['Amount', amount]
    ].filter(function (d) { return d[1]; });
    var intro = 'Please pay ' + amount + ' by bank transfer or PayID by ' + payBy +
      '. Use your order ID ' + orderId + ' as the payment reference so we can match your payment.';
    var s = EMAIL_STYLE;
    var html = htmlParagraph_(intro) +
      '<table role="presentation" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin:0 0 12px;">' +
      details.map(function (d) {
        return '<tr><td style="padding:4px 16px 4px 0;color:#555555;">' + escapeHtml(d[0]) + '</td>' +
          '<td style="padding:4px 0;font-weight:bold;' + (d[0] === 'Reference' ? 'color:' + s.blue + ';' : '') + '">' + escapeHtml(d[1]) + '</td></tr>';
      }).join('') + '</table>';
    return {
      heading: 'How to pay',
      textLines: [intro, ''].concat(details.map(function (d) { return d[0] + ': ' + d[1]; })),
      html: html
    };
  }
  var inPerson = 'Please pay ' + amount + ' in person at a Tuesday run on or before ' + payBy +
    '. Give your name and order ID ' + orderId + ' when you pay.';
  return { heading: 'How to pay', textLines: [inPerson], html: htmlParagraph_(inPerson) };
}

function unpaidRule_(config) {
  return 'Unpaid orders won\u2019t be ordered: if we haven\u2019t received your payment by ' +
    formatLongDate(config.closes) + ', your order will be cancelled and left out of the supplier order.';
}

/** Member confirmation email. Returns { subject, text, html }. */
function renderOrderEmail(order, orderId, config) {
  var pay = paymentInstructions_(order, orderId, config);
  var rule = unpaidRule_(config);
  var intro = 'Hi ' + order.name + ', thanks for your pre-order' + (config.round ? ' in the ' + config.round + ' round' : '') +
    '. Your order ID is ' + orderId + '.';
  var contact = config.clubEmail
    ? 'Questions? Reply to this email or write to ' + config.clubEmail + '.'
    : 'Questions? Reply to this email.';

  var text = [
    intro,
    '',
    'YOUR ORDER',
    formatItemsText(order.lines),
    'Order total: ' + formatMoney(order.total),
    'Payment method: ' + payMethodLabel(order.payMethod),
    '',
    pay.heading.toUpperCase()
  ].concat(pay.textLines).concat([
    '',
    rule
  ]).concat(config.collectionInfo ? ['', 'COLLECTION', config.collectionInfo] : []).concat([
    '',
    contact,
    '',
    CLUB_NAME
  ]).join('\n');

  var html = htmlWrap_('Order ' + orderId + ' received',
    htmlParagraph_(intro) +
    htmlSection_('Your order', htmlItemsTable_(order.lines, order.total) +
      '<p style="margin:12px 0 0;">Payment method: ' + escapeHtml(payMethodLabel(order.payMethod)) + '</p>') +
    htmlSection_(pay.heading, pay.html) +
    '<p style="margin:16px 0;padding:12px 14px;border-left:3px solid ' + EMAIL_STYLE.blue + ';background:#ffffff;">' +
    '<strong>' + escapeHtml(rule) + '</strong></p>' +
    (config.collectionInfo ? htmlSection_('Collection', htmlParagraph_(config.collectionInfo)) : '') +
    htmlParagraph_(contact));

  return {
    subject: 'Your SHR merch order ' + orderId,
    text: text,
    html: html
  };
}

/** Club copy of a new order. Returns { subject, text, html }. */
function renderClubEmail(order, orderId, config) {
  var contactRows = [
    ['Order ID', orderId],
    ['Round', config.round],
    ['Name', order.name],
    ['Email', order.email],
    ['Phone', order.phone],
    ['Pay method', payMethodLabel(order.payMethod)],
    ['Total', formatMoney(order.total)],
    ['Pay by', formatLongDate(config.closes)]
  ];
  var text = ['New merch pre-order.', '']
    .concat(contactRows.map(function (r) { return r[0] + ': ' + r[1]; }))
    .concat(['', 'ITEMS', formatItemsText(order.lines), '',
      'The order is in the Orders tab with status Unpaid. Mark it Paid once payment arrives.'])
    .join('\n');
  var html = htmlWrap_('New order ' + orderId,
    '<table role="presentation" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin:0 0 12px;">' +
    contactRows.map(function (r) {
      return '<tr><td style="padding:4px 16px 4px 0;color:#555555;">' + escapeHtml(r[0]) + '</td>' +
        '<td style="padding:4px 0;font-weight:bold;">' + escapeHtml(r[1]) + '</td></tr>';
    }).join('') + '</table>' +
    htmlSection_('Items', htmlItemsTable_(order.lines, order.total)) +
    htmlParagraph_('The order is in the Orders tab with status Unpaid. Mark it Paid once payment arrives.'));
  return {
    subject: '[SHR merch] New order ' + orderId + ' from ' + order.name + ' (' + formatMoney(order.total) + ')',
    text: text,
    html: html
  };
}

/** One Orders row, in ORDER_HEADERS order. User-entered text is stored as text. */
function buildOrderRow(order, orderId, config, timestamp) {
  return [
    orderId,
    timestamp,
    config.round,
    sheetText(order.name),
    sheetText(order.email),
    sheetText(order.phone),
    formatItemsText(order.lines),
    formatItemsJson(order.lines),
    order.total,
    order.payMethod,
    'Unpaid',
    ''
  ];
}

// ---------------------------------------------------------------------------
// Web app entry points
// ---------------------------------------------------------------------------

function doPost(e) {
  var result;
  try {
    result = handleOrder_(e);
  } catch (err) {
    console.error('doPost failed: ' + (err && err.stack ? err.stack : err));
    result = { ok: false, error: 'Something went wrong. Please try again later.' };
  }
  return jsonOutput_(result);
}

/** Lets you open the /exec URL in a browser to check the deployment is live. */
function doGet() {
  return jsonOutput_({ ok: false, error: 'Send orders to this URL with POST.' });
}

function jsonOutput_(obj) {
  var out = obj.ok
    ? { ok: true, orderId: obj.orderId, total: obj.total }
    : { ok: false, error: String(obj.error || 'Something went wrong.') };
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function handleOrder_(e) {
  var body = e && e.postData && typeof e.postData.contents === 'string' ? e.postData.contents : '';
  if (!body) return { ok: false, error: 'Invalid request.' };
  if (body.length > MAX_BODY_CHARS) return { ok: false, error: 'Your order is too large.' };

  var payload;
  try {
    payload = JSON.parse(body);
  } catch (err) {
    return { ok: false, error: 'Invalid request.' };
  }

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var config = readConfig_(ss);
  var products = readProducts_(ss);

  var check = validateOrder(payload, products, config, todayYmd_());
  if (!check.ok) return check;
  var order = check.order;

  if (!allowRequest_(order.email)) {
    return { ok: false, error: 'Too many orders from this email address. Please wait a few minutes and try again.' };
  }

  var saved = appendOrder_(ss, order, config);
  if (!saved) return { ok: false, error: 'The shop is busy. Please try again in a moment.' };

  sendOrderEmails_(ss, order, saved.orderId, saved.row, config);

  return { ok: true, orderId: saved.orderId, total: order.total };
}

// ---------------------------------------------------------------------------
// Sheet, cache, lock and mail access
// ---------------------------------------------------------------------------

function todayYmd_() {
  return Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd');
}

function readConfig_(ss) {
  var sheet = ss.getSheetByName(SHEET_CONFIG);
  if (!sheet) throw new Error('Missing ' + SHEET_CONFIG + ' tab. Run setup().');
  var last = sheet.getLastRow();
  var rows = last >= 2 ? sheet.getRange(2, 1, last - 1, 2).getValues() : [];
  var tz = ss.getSpreadsheetTimeZone();
  return parseConfig(rows, function (d) { return Utilities.formatDate(d, tz, 'yyyy-MM-dd'); });
}

function readProducts_(ss) {
  var sheet = ss.getSheetByName(SHEET_PRODUCTS);
  if (!sheet) throw new Error('Missing ' + SHEET_PRODUCTS + ' tab. Run setup().');
  var last = sheet.getLastRow();
  var rows = last >= 2 ? sheet.getRange(2, 1, last - 1, PRODUCT_HEADERS.length).getValues() : [];
  return parseProducts(rows);
}

/** Per-email rate limit: at most RATE_LIMIT_MAX accepted requests per window. */
function allowRequest_(email) {
  var cache = CacheService.getScriptCache();
  var digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, email.trim().toLowerCase(), Utilities.Charset.UTF_8);
  var key = 'rl:' + Utilities.base64EncodeWebSafe(digest);
  var count = Number(cache.get(key) || 0);
  if (count >= RATE_LIMIT_MAX) return false;
  cache.put(key, String(count + 1), RATE_LIMIT_WINDOW_SECONDS);
  return true;
}

/**
 * Allocates the next SHR-#### ID and appends the row while holding the script
 * lock, so concurrent orders never share an ID. Returns null if the lock is busy.
 */
function appendOrder_(ss, order, config) {
  var sheet = ss.getSheetByName(SHEET_ORDERS);
  if (!sheet) throw new Error('Missing ' + SHEET_ORDERS + ' tab. Run setup().');
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) return null;
  try {
    var last = sheet.getLastRow();
    var ids = last >= 2 ? sheet.getRange(2, ORDER_COL.id, last - 1, 1).getValues().map(function (r) { return r[0]; }) : [];
    var orderId = nextOrderId(ids);
    sheet.appendRow(buildOrderRow(order, orderId, config, new Date()));
    SpreadsheetApp.flush();
    return { orderId: orderId, row: sheet.getLastRow() };
  } finally {
    lock.releaseLock();
  }
}

/**
 * The order is already saved, so mail failures are recorded in Notes for the
 * club to follow up instead of failing the request (a retry would duplicate it).
 */
function sendOrderEmails_(ss, order, orderId, row, config) {
  var problems = [];
  var member = renderOrderEmail(order, orderId, config);
  try {
    var memberMail = { to: order.email, subject: member.subject, body: member.text, htmlBody: member.html, name: CLUB_NAME };
    if (config.clubEmail) memberMail.replyTo = config.clubEmail;
    MailApp.sendEmail(memberMail);
  } catch (err) {
    problems.push('Member email failed: ' + err);
  }
  if (config.clubEmail) {
    var club = renderClubEmail(order, orderId, config);
    try {
      MailApp.sendEmail({ to: config.clubEmail, subject: club.subject, body: club.text, htmlBody: club.html, name: CLUB_NAME, replyTo: order.email });
    } catch (err) {
      problems.push('Club email failed: ' + err);
    }
  } else {
    problems.push('No club email in Config.');
  }
  if (problems.length) {
    console.error(orderId + ': ' + problems.join(' '));
    ss.getSheetByName(SHEET_ORDERS).getRange(row, ORDER_COL.notes).setValue(problems.join(' '));
  }
}

// ---------------------------------------------------------------------------
// One-time setup (run from the Apps Script editor)
// ---------------------------------------------------------------------------

/**
 * Creates the Orders, Products, Config and Summary tabs with headers if they
 * are missing, seeds placeholder Products and Config rows, and formats the
 * Orders tab. Safe to run again: existing rows are never overwritten.
 */
function setup() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (ss.getSpreadsheetTimeZone() !== TIMEZONE) ss.setSpreadsheetTimeZone(TIMEZONE);

  var orders = ensureSheet_(ss, SHEET_ORDERS, ORDER_HEADERS);
  var products = ensureSheet_(ss, SHEET_PRODUCTS, PRODUCT_HEADERS);
  var config = ensureSheet_(ss, SHEET_CONFIG, CONFIG_HEADERS);
  ensureSheet_(ss, SHEET_SUMMARY, SUMMARY_HEADERS);

  // Orders: text phone column, money total, status dropdown.
  var orderRows = orders.getMaxRows() - 1;
  orders.getRange(2, ORDER_COL.phone, orderRows, 1).setNumberFormat('@');
  orders.getRange(2, ORDER_COL.total, orderRows, 1).setNumberFormat('$#,##0.00');
  orders.getRange(2, ORDER_COL.timestamp, orderRows, 1).setNumberFormat('yyyy-mm-dd hh:mm');
  orders.getRange(2, ORDER_COL.status, orderRows, 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(ORDER_STATUSES, true).setAllowInvalid(false).build());

  if (products.getLastRow() < 2) {
    products.getRange(2, 1, PRODUCT_SEED.length, PRODUCT_HEADERS.length).setValues(PRODUCT_SEED);
  }
  products.getRange(2, 4, products.getMaxRows() - 1, 1).setNumberFormat('@');
  products.getRange(2, 5, products.getMaxRows() - 1, 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireCheckbox().build());

  var existing = {};
  if (config.getLastRow() >= 2) {
    config.getRange(2, 1, config.getLastRow() - 1, 1).getValues().forEach(function (r) {
      existing[normalizeKey(r[0])] = true;
    });
  }
  // Plain text keeps leading zeros in BSB/account numbers.
  config.getRange(2, 2, config.getMaxRows() - 1, 1).setNumberFormat('@');
  var missing = CONFIG_SEED.filter(function (r) { return !existing[normalizeKey(r[0])]; }).map(function (r) {
    return [r[0], typeof r[1] === 'string' ? sheetText(r[1]) : r[1], r[2]];
  });
  if (missing.length) {
    config.getRange(config.getLastRow() + 1, 1, missing.length, CONFIG_HEADERS.length).setValues(missing);
  }

  if (Session.getScriptTimeZone() !== TIMEZONE) {
    console.warn('Script time zone is ' + Session.getScriptTimeZone() + '. Set it to ' + TIMEZONE +
      ' in Project Settings so triggers run on Sydney days.');
  }
  console.log('Setup complete. Replace the PLACEHOLDER values in the Config and Products tabs before going live.');
}

function ensureSheet_(ss, name, headers) {
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    var sheets = ss.getSheets();
    // Reuse the blank default tab of a brand-new spreadsheet.
    if (name === SHEET_ORDERS && sheets.length === 1 && sheets[0].getLastRow() === 0 &&
        !ss.getSheetByName(SHEET_PRODUCTS) && !ss.getSheetByName(SHEET_CONFIG)) {
      sheet = sheets[0].setName(name);
    } else {
      sheet = ss.insertSheet(name);
    }
  }
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sheet.setFrozenRows(1);
    return sheet;
  }
  var current = sheet.getRange(1, 1, 1, headers.length).getValues()[0].map(function (h) { return String(h).trim(); });
  for (var i = 0; i < headers.length; i++) {
    if (current[i] !== headers[i]) {
      throw new Error('The ' + name + ' tab header row should be: ' + headers.join(' | ') +
        '. Found: ' + current.join(' | ') + '. Fix the header row (or rename the tab) and run setup() again.');
    }
  }
  return sheet;
}
