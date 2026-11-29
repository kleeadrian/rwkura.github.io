// Shared in-memory fakes of the Apps Script services used by Code.gs.
'use strict';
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
  clearContent() {
    for (let r = 0; r < this.rows; r++) {
      const line = this.sheet.data[this.row - 1 + r];
      if (!line) continue;
      for (let c = 0; c < this.cols; c++) if (this.col - 1 + c < line.length) line[this.col - 1 + c] = '';
    }
    return this;
  }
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
  const state = { lockAvailable: true, mailFails: false, locks: 0, quota: 100 };
  const triggers = [];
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
        if (state.quota < 1) throw new Error('Email quota exceeded');
        state.quota--;
        mail.push(m);
      },
      getRemainingDailyQuota: () => state.quota
    },
    ScriptApp: {
      getProjectTriggers: () => triggers.slice(),
      deleteTrigger: (t) => { triggers.splice(triggers.indexOf(t), 1); },
      newTrigger(handler) {
        const spec = { handler };
        const b = {
          timeBased: () => b,
          everyDays: (n) => { spec.everyDays = n; return b; },
          atHour: (h) => { spec.hour = h; return b; },
          inTimezone: (tz) => { spec.tz = tz; return b; },
          create: () => { const t = { spec, getHandlerFunction: () => handler }; triggers.push(t); return t; }
        };
        return b;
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
  return { ctx, ss, mail, cache, state, triggers };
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

module.exports = { makeEnv, post, goodOrder, setupEnv };
