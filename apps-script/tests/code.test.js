// Dependency-free tests for Code.gs. Run with: node --test apps-script/tests/*.test.js
// Code.gs is loaded into a VM context with small in-memory fakes of the
// Apps Script services it uses.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'Code.gs'), 'utf8');

function ymdIn(date, tz) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

class FakeRange {
  constructor(sheet, row, col, rows, cols) { Object.assign(this, { sheet, row, col, rows, cols }); }
  getValues() {
    const out = [];
    for (let r = 0; r < this.rows; r++) {
      const line = [];
      for (let c = 0; c < this.cols; c++) {
        const v = (this.sheet.data[this.row - 1 + r] || [])[this.col - 1 + c];
        line.push(v === undefined ? '' : v);
      }
      out.push(line);
    }
    return out;
  }
  setValues(values) {
    values.forEach((line, r) => line.forEach((v, c) => this.sheet.set(this.row + r, this.col + c, v)));
    return this;
  }
  setValue(v) { this.sheet.set(this.row, this.col, v); return this; }
  setNumberFormat() { return this; }
  setDataValidation() { return this; }
  setFontWeight() { return this; }
}

class FakeSheet {
  constructor(name) { this.name = name; this.data = []; }
  getName() { return this.name; }
  setName(n) { this.name = n; return this; }
  set(row, col, v) {
    while (this.data.length < row) this.data.push([]);
    // Sheets stores a leading apostrophe as a "text" marker, not as content.
    this.data[row - 1][col - 1] = typeof v === 'string' && v.startsWith("'") ? v.slice(1) : v;
  }
  getLastRow() {
    for (let i = this.data.length - 1; i >= 0; i--) {
      if ((this.data[i] || []).some((v) => v !== '' && v !== undefined)) return i + 1;
    }
    return 0;
  }
  getMaxRows() { return 1000; }
  getRange(row, col, rows = 1, cols = 1) {
    if (typeof row === 'string') throw new Error('A1 ranges not supported by fake');
    if (rows < 1 || cols < 1) throw new Error('Invalid range size');
    return new FakeRange(this, row, col, rows, cols);
  }
  appendRow(values) { const r = this.getLastRow() + 1; values.forEach((v, c) => this.set(r, c + 1, v)); return this; }
  setFrozenRows() { return this; }
}

class FakeSpreadsheet {
  constructor() { this.sheets = [new FakeSheet('Sheet1')]; this.tz = 'America/New_York'; }
  getSheetByName(n) { return this.sheets.find((s) => s.name === n) || null; }
  getSheets() { return this.sheets.slice(); }
  insertSheet(n) { const s = new FakeSheet(n); this.sheets.push(s); return s; }
  getSpreadsheetTimeZone() { return this.tz; }
  setSpreadsheetTimeZone(tz) { this.tz = tz; }
}

function makeEnv(opts = {}) {
  const ss = new FakeSpreadsheet();
  const mail = [];
  const cache = new Map();
  const state = { lockAvailable: true, mailFails: false, locks: 0 };
  const validationBuilder = () => {
    const b = { requireValueInList: () => b, setAllowInvalid: () => b, requireCheckbox: () => b, build: () => ({}) };
    return b;
  };
  const ctx = {
    console: { log() {}, warn() {}, error() {} },
    SpreadsheetApp: { getActiveSpreadsheet: () => ss, flush() {}, newDataValidation: validationBuilder },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput(text) {
        return { text, mime: null, setMimeType(m) { this.mime = m; return this; } };
      }
    },
    MailApp: {
      sendEmail(m) {
        if (state.mailFails) throw new Error('Service invoked too many times');
        mail.push(m);
      }
    },
    CacheService: {
      getScriptCache: () => ({ get: (k) => (cache.has(k) ? cache.get(k) : null), put: (k, v) => cache.set(k, v) })
    },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => { if (state.lockAvailable) { state.locks++; return true; } return false; },
        releaseLock: () => { state.locks--; }
      })
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256' },
      Charset: { UTF_8: 'utf8' },
      computeDigest: (alg, s) => Array.from(crypto.createHash(alg).update(s, 'utf8').digest()),
      base64EncodeWebSafe: (bytes) => Buffer.from(bytes.map((b) => b & 255)).toString('base64url'),
      formatDate(date, tz, fmt) {
        if (fmt !== 'yyyy-MM-dd') throw new Error('Unsupported format ' + fmt);
        return ymdIn(date, tz);
      }
    },
    Session: { getScriptTimeZone: () => 'Australia/Sydney' }
  };
  vm.createContext(ctx);
  vm.runInContext(SOURCE, ctx, { filename: 'Code.gs' });
  ctx.todayYmd_ = () => opts.today || '2027-01-10';
  return { ctx, ss, mail, cache, state };
}

function post(env, payload) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const out = env.ctx.doPost({ postData: { contents: body, type: 'text/plain' } });
  assert.equal(out.mime, 'application/json');
  return JSON.parse(out.text);
}

const goodOrder = (over = {}) => Object.assign({
  name: 'Jane Runner', email: 'jane@example.com', phone: '0412 345 678', payMethod: 'transfer',
  items: [{ sku: 'singlet', size: 'M', qty: 2, price: 1 }, { sku: 'hat', size: 'One size', qty: 1 }],
  website: ''
}, over);

const setupEnv = (opts) => { const env = makeEnv(opts); env.ctx.setup(); return env; };

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test('order IDs are sequential, padded and tolerate gaps and junk', () => {
  const { ctx } = makeEnv();
  assert.equal(ctx.nextOrderId([]), 'SHR-0001');
  assert.equal(ctx.nextOrderId(['SHR-0041', '', 'manual', 'SHR-0009']), 'SHR-0042');
  assert.equal(ctx.nextOrderId(['SHR-9999']), 'SHR-10000');
  assert.equal(ctx.formatOrderId(7), 'SHR-0007');
});

test('money and dates format for emails', () => {
  const { ctx } = makeEnv();
  assert.equal(ctx.formatMoney(85), '$85');
  assert.equal(ctx.formatMoney(12.5), '$12.50');
  assert.equal(ctx.formatMoney(0.1 + 0.2), '$0.30');
  assert.equal(ctx.formatLongDate('2027-01-20'), 'Wednesday 20 January 2027');
  assert.equal(ctx.isValidYmd('2027-02-30'), false);
});

test('parseConfig handles Date cells and labelled keys', () => {
  const { ctx } = makeEnv();
  const cfg = ctx.parseConfig([
    ['round', 'Summer 2027'], ['open', 'TRUE'], ['closes', new Date(Date.UTC(2027, 0, 20))],
    ['club email', 'shr-merch@example.org'], ['PayID', 'payments@example.org'], ['account name', 'X']
  ], (d) => d.toISOString().slice(0, 10));
  assert.equal(cfg.closes, '2027-01-20');
  assert.equal(cfg.open, true);
  assert.equal(cfg.clubEmail, 'shr-merch@example.org');
  assert.equal(cfg.payId, 'payments@example.org');
  assert.equal(cfg.accountName, 'X');
  assert.equal(ctx.parseConfig([['closes', '5/1/2027']]).closes, '2027-01-05');
  assert.equal(ctx.parseConfig([['closes', ' 2027-01-20 ']]).closes, '2027-01-20');
});

function pureFixtures(ctx) {
  const products = ctx.parseProducts([
    ['shirt', 'SHR Shirt', 45, 'XS,S,M,L,XL,XXL', true],
    ['singlet', 'SHR Singlet', 35, 'XS, S, M, L', true],
    ['hat', 'SHR Hat', 30, 'One size', true],
    ['socks', 'SHR Socks', 15, 'One size', false]
  ]);
  const config = { round: 'Summer 2027', open: true, closes: '2027-01-20', clubEmail: 'shr-merch@example.org' };
  return { products, config };
}

test('validateOrder computes the total from Products and ignores client prices', () => {
  const { ctx } = makeEnv();
  const { products, config } = pureFixtures(ctx);
  const r = ctx.validateOrder(goodOrder(), products, config, '2027-01-10');
  assert.equal(r.ok, true);
  assert.equal(r.order.total, 100);
  assert.equal(r.order.lines[0].price, 35);
  assert.equal(r.order.lines[0].lineTotal, 70);
});

test('validateOrder rejects bad input', () => {
  const { ctx } = makeEnv();
  const { products, config } = pureFixtures(ctx);
  const v = (over, cfg = config, today = '2027-01-10') => ctx.validateOrder(goodOrder(over), products, cfg, today);
  const cases = [
    [{ website: 'http://spam' }, /could not be submitted/],
    [{ name: '   ' }, /name/],
    [{ name: 'x'.repeat(101) }, /name/],
    [{ email: 'not-an-email' }, /email/],
    [{ email: 'a@b' }, /email/],
    [{ phone: '123' }, /phone/],
    [{ phone: '0412 345 678 <b>' }, /phone/],
    [{ payMethod: 'cash' }, /payment method/],
    [{ payMethod: undefined }, /payment method/],
    [{ items: [] }, /empty/],
    [{ items: 'singlet' }, /empty/],
    [{ items: [{ sku: 'mug', size: 'M', qty: 1 }] }, /no longer available/],
    [{ items: [{ sku: 'socks', size: 'One size', qty: 1 }] }, /SHR Socks is no longer available/],
    [{ items: [{ sku: 'singlet', size: 'XXL', qty: 1 }] }, /valid size/],
    [{ items: [{ sku: 'singlet', size: 'm', qty: 1 }] }, /valid size/],
    [{ items: [{ sku: 'singlet', size: 'M', qty: 0 }] }, /between 1 and 10/],
    [{ items: [{ sku: 'singlet', size: 'M', qty: 11 }] }, /between 1 and 10/],
    [{ items: [{ sku: 'singlet', size: 'M', qty: 2.5 }] }, /between 1 and 10/],
    [{ items: [{ sku: 'singlet', size: 'M', qty: '-1' }] }, /between 1 and 10/],
    [{ items: [{ sku: 'singlet', size: 'M', qty: 6 }, { sku: 'singlet', size: 'M', qty: 5 }] }, /between 1 and 10/],
    [{ items: [{ sku: '__proto__', size: 'M', qty: 1 }] }, /no longer available/]
  ];
  for (const [over, re] of cases) {
    const r = v(over);
    assert.equal(r.ok, false, JSON.stringify(over));
    assert.match(r.error, re, JSON.stringify(over));
  }
  assert.equal(ctx.validateOrder(null, products, config, '2027-01-10').ok, false);
  assert.equal(ctx.validateOrder([], products, config, '2027-01-10').ok, false);
});

test('validateOrder enforces the round state in Sydney dates', () => {
  const { ctx } = makeEnv();
  const { products, config } = pureFixtures(ctx);
  assert.equal(ctx.validateOrder(goodOrder(), products, config, '2027-01-20').ok, true, 'close day is inclusive');
  const past = ctx.validateOrder(goodOrder(), products, config, '2027-01-21');
  assert.equal(past.ok, false);
  assert.match(past.error, /closed on Wednesday 20 January 2027/);
  assert.equal(ctx.validateOrder(goodOrder(), products, Object.assign({}, config, { open: false }), '2027-01-10').ok, false);
  assert.equal(ctx.validateOrder(goodOrder(), products, Object.assign({}, config, { closes: '' }), '2027-01-10').ok, false);
});

test('validateOrder merges duplicate lines and accepts numeric-string qty', () => {
  const { ctx } = makeEnv();
  const { products, config } = pureFixtures(ctx);
  const r = ctx.validateOrder(goodOrder({ items: [
    { sku: 'singlet', size: 'M', qty: 3 }, { sku: 'singlet', size: 'M', qty: '2' }, { sku: 'shirt', size: 'L', qty: 1 }
  ] }), products, config, '2027-01-10');
  assert.equal(r.ok, true);
  assert.equal(r.order.lines.length, 2);
  assert.equal(r.order.lines[0].qty, 5);
  assert.equal(r.order.total, 5 * 35 + 45);
  assert.equal(ctx.formatItemsJson(r.order.lines),
    '[{"sku":"singlet","size":"M","qty":5,"price":35},{"sku":"shirt","size":"L","qty":1,"price":45}]');
});

test('emails escape user input and include payment details', () => {
  const { ctx } = makeEnv();
  const { products } = pureFixtures(ctx);
  const config = {
    round: 'Summer 2027', open: true, closes: '2027-01-20', clubEmail: 'shr-merch@example.org',
    accountName: 'Example', bsb: '000-000', account: '00000000', payId: 'payments@example.org',
    collectionInfo: 'Collect at a Tuesday run.'
  };
  const r = ctx.validateOrder(goodOrder({ name: '<img src=x onerror=alert(1)> & "Co"' }), products, config, '2027-01-10');
  const mail = ctx.renderOrderEmail(r.order, 'SHR-0042', config);
  assert.equal(mail.subject, 'Your SHR merch order SHR-0042');
  assert.ok(!mail.html.includes('<img src=x'));
  assert.ok(mail.html.includes('&lt;img src=x onerror=alert(1)&gt; &amp; &quot;Co&quot;'));
  for (const s of ['SHR-0042', '000-000', '00000000', 'payments@example.org', '$100', 'Wednesday 20 January 2027',
    'Unpaid orders won\u2019t be ordered', 'Collect at a Tuesday run.', 'SHR Singlet', 'One size']) {
    assert.ok(mail.text.includes(s), 'text missing ' + s);
    assert.ok(mail.html.includes(ctx.escapeHtml(s)), 'html missing ' + s);
  }
  assert.match(mail.text, /Use your order ID SHR-0042 as the payment reference/);

  const inPerson = ctx.renderOrderEmail(Object.assign({}, r.order, { payMethod: 'in_person' }), 'SHR-0042', config);
  assert.match(inPerson.text, /in person at a Tuesday run on or before Wednesday 20 January 2027/);
  assert.ok(!inPerson.text.includes('000-000'), 'no bank details for in-person orders');

  const club = ctx.renderClubEmail(r.order, 'SHR-0042', config);
  assert.ok(club.text.includes('jane@example.com') && club.text.includes('0412 345 678'));
  assert.ok(!club.html.includes('<img src=x'));
});

// ---------------------------------------------------------------------------
// setup() and doPost against fake services
// ---------------------------------------------------------------------------

test('setup creates tabs, seeds placeholders and is idempotent', () => {
  const env = makeEnv();
  env.ctx.setup();
  env.ctx.setup();
  const names = env.ss.getSheets().map((s) => s.getName());
  assert.deepEqual(names, ['Orders', 'Products', 'Config', 'Summary']);
  assert.equal(env.ss.tz, 'Australia/Sydney');
  const orders = env.ss.getSheetByName('Orders');
  assert.deepEqual(orders.data[0], ['Order ID', 'Timestamp', 'Round', 'Name', 'Email', 'Phone', 'Items',
    'Items JSON', 'Total', 'Pay method', 'Status', 'Notes']);
  const products = env.ss.getSheetByName('Products');
  assert.equal(products.getLastRow(), 5);
  assert.deepEqual(products.data.slice(1).map((r) => r[0]), ['shirt', 'singlet', 'hat', 'socks']);
  assert.equal(products.data[3][3], 'One size');
  assert.equal(products.data[4][3], 'One size');
  const config = env.ss.getSheetByName('Config');
  assert.equal(config.getLastRow(), 10);
  const cfg = Object.fromEntries(config.data.slice(1).map((r) => [r[0], r[1]]));
  assert.equal(cfg['club email'], 'shr-merch@example.org');
  assert.equal(cfg.BSB, '000-000');
  assert.equal(cfg.PayID, 'payments@example.org');
  assert.equal(cfg.account, '00000000');
  assert.equal(cfg.closes, '2027-01-20');
});

test('setup refuses to reuse a tab with the wrong headers', () => {
  const env = makeEnv();
  env.ss.insertSheet('Orders').appendRow(['Something', 'else']);
  assert.throws(() => env.ctx.setup(), /Orders tab header row should be/);
});

test('doPost saves an order, emails member and club, and returns the contract shape', () => {
  const env = setupEnv();
  const res = post(env, goodOrder());
  assert.deepEqual(res, { ok: true, orderId: 'SHR-0001', total: 100 });
  const row = env.ss.getSheetByName('Orders').data[1];
  assert.equal(row.length, 12);
  assert.equal(row[0], 'SHR-0001');
  assert.equal(Object.prototype.toString.call(row[1]), '[object Date]');
  assert.equal(row[2], 'Summer 2027');
  assert.equal(row[3], 'Jane Runner');
  assert.equal(row[4], 'jane@example.com');
  assert.equal(row[5], '0412 345 678');
  assert.equal(row[6], '2 × SHR Singlet (M) @ $35 = $70\n1 × SHR Hat (One size) @ $30 = $30');
  assert.deepEqual(JSON.parse(row[7]), [{ sku: 'singlet', size: 'M', qty: 2, price: 35 }, { sku: 'hat', size: 'One size', qty: 1, price: 30 }]);
  assert.equal(row[8], 100);
  assert.equal(row[9], 'transfer');
  assert.equal(row[10], 'Unpaid');
  assert.equal(row[11], '');
  assert.equal(env.mail.length, 2);
  assert.equal(env.mail[0].to, 'jane@example.com');
  assert.equal(env.mail[0].replyTo, 'shr-merch@example.org');
  assert.ok(env.mail[0].htmlBody && env.mail[0].body);
  assert.equal(env.mail[1].to, 'shr-merch@example.org');
  assert.equal(env.mail[1].replyTo, 'jane@example.com');
  assert.equal(env.state.locks, 0, 'lock released');

  const second = post(env, goodOrder({ email: 'sam@example.com', payMethod: 'in_person', items: [{ sku: 'socks', size: 'One size', qty: 3 }] }));
  assert.deepEqual(second, { ok: true, orderId: 'SHR-0002', total: 45 });
});

test('doPost stores formula-like input as plain text', () => {
  const env = setupEnv();
  post(env, goodOrder({ name: '=HYPERLINK("http://x","y")', phone: '+61 412 345 678' }));
  const sheet = env.ss.getSheetByName('Orders');
  // The fake strips the apostrophe exactly as Sheets does; check what was written.
  const appended = [];
  const orig = sheet.appendRow.bind(sheet);
  sheet.appendRow = (v) => { appended.push(v); return orig(v); };
  post(env, goodOrder({ email: 'b@example.com', name: '=1+1' }));
  assert.equal(appended[0][3], "'=1+1");
  assert.equal(appended[0][5], "'0412 345 678");
});

test('doPost rejects honeypot, closed rounds, bad JSON and oversize bodies without saving', () => {
  const env = setupEnv({ today: '2027-01-21' });
  assert.match(post(env, goodOrder()).error, /closed on/);
  env.ctx.todayYmd_ = () => '2027-01-10';
  assert.deepEqual(Object.keys(post(env, goodOrder({ website: 'bot' }))), ['ok', 'error']);
  assert.equal(post(env, '{not json').error, 'Invalid request.');
  assert.equal(post(env, 'x'.repeat(10001)).error, 'Your order is too large.');
  assert.equal(JSON.parse(env.ctx.doPost({}).text).ok, false);
  const config = env.ss.getSheetByName('Config');
  config.data.find((r) => r[0] === 'open')[1] = false;
  assert.match(post(env, goodOrder()).error, /closed/);
  assert.equal(env.ss.getSheetByName('Orders').getLastRow(), 1);
  assert.equal(env.mail.length, 0);
});

test('doPost rate-limits per email (case-insensitive)', () => {
  const env = setupEnv();
  for (let i = 0; i < 3; i++) assert.equal(post(env, goodOrder({ email: i % 2 ? 'Jane@Example.com' : 'jane@example.com' })).ok, true);
  const blocked = post(env, goodOrder());
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /Too many orders/);
  assert.equal(post(env, goodOrder({ email: 'other@example.com' })).ok, true);
  assert.equal(env.ss.getSheetByName('Orders').getLastRow(), 5);
});

test('doPost reports a busy lock without saving', () => {
  const env = setupEnv();
  env.state.lockAvailable = false;
  const res = post(env, goodOrder());
  assert.equal(res.ok, false);
  assert.match(res.error, /busy/);
  assert.equal(env.ss.getSheetByName('Orders').getLastRow(), 1);
});

test('doPost keeps the order and notes a mail failure', () => {
  const env = setupEnv();
  env.state.mailFails = true;
  const res = post(env, goodOrder());
  assert.deepEqual(res, { ok: true, orderId: 'SHR-0001', total: 100 });
  assert.match(env.ss.getSheetByName('Orders').data[1][11], /Member email failed.*Club email failed/);
});

test('doPost uses Products tab prices and active flags', () => {
  const env = setupEnv();
  const products = env.ss.getSheetByName('Products');
  products.data[2][2] = 40; // singlet
  products.data[3][4] = false; // hat inactive
  assert.match(post(env, goodOrder()).error, /SHR Hat is no longer available/);
  assert.deepEqual(post(env, goodOrder({ items: [{ sku: 'singlet', size: 'M', qty: 2, price: 0.01 }] })),
    { ok: true, orderId: 'SHR-0001', total: 80 });
});

test('doGet answers with a JSON hint', () => {
  const env = makeEnv();
  const out = env.ctx.doGet();
  assert.equal(out.mime, 'application/json');
  assert.equal(JSON.parse(out.text).ok, false);
});
