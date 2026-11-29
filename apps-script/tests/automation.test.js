// Tests for the round automation in Code.gs: sendReminders, closeRound,
// installTriggers and the Summary tab. Run with: node --test apps-script/tests/*.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeEnv, post, goodOrder, setupEnv } = require('./fakes.js');

const COL = { id: 0, timestamp: 1, round: 2, name: 3, email: 4, items: 6, itemsJson: 7, total: 8, payMethod: 9, status: 10, notes: 11 };

/**
 * Four orders in Summer 2027 plus one from an older round:
 * SHR-0001 jane (transfer, Unpaid), SHR-0002 sam (in_person, Paid),
 * SHR-0003 pat (in_person, Unpaid), SHR-0004 old round (Unpaid), SHR-0005 lee (transfer, Unpaid).
 */
function roundEnv() {
  const env = setupEnv({ today: '2027-01-10' });
  post(env, goodOrder());
  post(env, goodOrder({ name: 'Sam', email: 'sam@example.com', payMethod: 'in_person', items: [{ sku: 'shirt', size: 'L', qty: 1 }] }));
  post(env, goodOrder({ name: 'Pat', email: 'pat@example.com', payMethod: 'in_person', items: [{ sku: 'socks', size: 'One size', qty: 3 }] }));
  post(env, goodOrder({ name: 'Old', email: 'old@example.com' }));
  post(env, goodOrder({ name: 'Lee', email: 'lee@example.com', items: [{ sku: 'singlet', size: 'M', qty: 1 }] }));
  const orders = rows(env);
  orders[1][COL.status] = 'Paid';
  orders[3][COL.round] = 'Winter 2026';
  env.mail.length = 0;
  env.state.quota = 100;
  return env;
}

const rows = (env) => env.ss.getSheetByName('Orders').data.slice(1);
const at = (env, today) => { env.ctx.todayYmd_ = () => today; };

test('sendReminders emails Unpaid orders of the current round once, from 2 days before close', () => {
  const env = roundEnv();
  at(env, '2027-01-17');
  assert.equal(env.ctx.sendReminders(), 0, 'too early');
  at(env, '2027-01-18');
  assert.equal(env.ctx.sendReminders(), 3);
  assert.deepEqual(env.mail.map((m) => m.to), ['jane@example.com', 'pat@example.com', 'lee@example.com']);
  const jane = env.mail[0];
  assert.equal(jane.subject, 'Reminder: pay for SHR merch order SHR-0001 by Wednesday 20 January 2027');
  assert.equal(jane.replyTo, 'shr-merch@example.org');
  assert.match(jane.body, /BSB: 000-000/);
  assert.match(jane.body, /Reference: SHR-0001/);
  assert.match(jane.body, /2 × SHR Singlet \(M\) @ \$35 = \$70/);
  assert.match(jane.body, /Unpaid orders won’t be ordered/);
  assert.match(env.mail[1].body, /in person at a Tuesday run/);
  assert.ok(!env.mail[1].body.includes('000-000'));
  assert.equal(rows(env)[0][COL.notes], 'Reminder sent 2027-01-18');
  assert.equal(rows(env)[1][COL.notes], '', 'paid order untouched');
  assert.equal(rows(env)[3][COL.notes], '', 'other round untouched');

  assert.equal(env.ctx.sendReminders(), 0, 'idempotent on the same day');
  at(env, '2027-01-19');
  assert.equal(env.ctx.sendReminders(), 0, 'idempotent on later days');
  at(env, '2027-01-21');
  assert.equal(env.ctx.sendReminders(), 0, 'nothing after close');
  assert.equal(env.mail.length, 3);
});

test('sendReminders catches up missed runs, skips same-day orders and keeps existing notes', () => {
  const env = roundEnv();
  rows(env)[4][COL.timestamp] = new Date('2027-01-19T02:00:00Z'); // 1pm Sydney on the 19th
  rows(env)[0][COL.notes] = 'Asked for pickup at Pyrmont';
  at(env, '2027-01-19');
  assert.equal(env.ctx.sendReminders(), 2);
  assert.equal(rows(env)[0][COL.notes], 'Asked for pickup at Pyrmont\nReminder sent 2027-01-19');
  assert.equal(rows(env)[4][COL.notes], '', 'placed today, not reminded yet');
  at(env, '2027-01-20');
  assert.equal(env.ctx.sendReminders(), 1);
  assert.equal(env.mail[2].to, 'lee@example.com');
});

test('sendReminders respects mail quota and failures without marking orders', () => {
  const env = roundEnv();
  at(env, '2027-01-18');
  env.state.quota = 1;
  assert.equal(env.ctx.sendReminders(), 1);
  assert.equal(rows(env).filter((r) => /Reminder sent/.test(r[COL.notes])).length, 1);
  env.state.quota = 100;
  env.state.mailFails = true;
  assert.equal(env.ctx.sendReminders(), 0);
  assert.equal(rows(env).filter((r) => /Reminder sent/.test(r[COL.notes])).length, 1);
  env.state.mailFails = false;
  assert.equal(env.ctx.sendReminders(), 2, 'remaining orders reminded on the next run');
});

test('closeRound cancels remaining Unpaid orders after close, notifies once, and is idempotent', () => {
  const env = roundEnv();
  rows(env)[0][COL.notes] = 'Reminder sent 2027-01-18';
  at(env, '2027-01-20');
  assert.equal(env.ctx.closeRound(), 0, 'close day still open');
  assert.equal(env.mail.length, 0);

  at(env, '2027-01-21');
  assert.equal(env.ctx.closeRound(), 3);
  const statuses = rows(env).map((r) => r[COL.status]);
  assert.deepEqual(statuses, ['Cancelled', 'Paid', 'Cancelled', 'Unpaid', 'Cancelled']);
  assert.equal(rows(env)[0][COL.notes], 'Reminder sent 2027-01-18\nCancelled unpaid 2027-01-21');
  assert.deepEqual(env.mail.map((m) => m.to),
    ['jane@example.com', 'pat@example.com', 'lee@example.com', 'shr-merch@example.org']);
  assert.equal(env.mail[0].subject, 'Your SHR merch order SHR-0001 has been cancelled');
  assert.match(env.mail[0].body, /won’t be included in the supplier order/);
  assert.match(env.mail[0].body, /Wednesday 20 January 2027/);
  assert.match(env.mail[3].subject, /Summer 2027 closed: 3 unpaid orders cancelled/);
  assert.match(env.mail[3].body, /SHR-0003  Pat  \$45/);

  assert.equal(env.ctx.closeRound(), 0, 'rerun does nothing');
  at(env, '2027-01-22');
  assert.equal(env.ctx.closeRound(), 0);
  assert.equal(env.mail.length, 4);
});

test('closeRound leaves orders Unpaid when mail quota runs out and notes mail failures', () => {
  const env = roundEnv();
  at(env, '2027-01-21');
  env.state.quota = 2;
  assert.equal(env.ctx.closeRound(), 1, 'one cancellation plus the club summary');
  assert.deepEqual(rows(env).map((r) => r[COL.status]), ['Cancelled', 'Paid', 'Unpaid', 'Unpaid', 'Unpaid']);
  env.state.quota = 100;
  env.state.mailFails = true;
  assert.equal(env.ctx.closeRound(), 2);
  assert.match(rows(env)[2][COL.notes], /Cancelled unpaid 2027-01-21\nCancellation email failed/);
  assert.equal(rows(env)[3][COL.status], 'Unpaid', 'other round untouched');
});

test('automation does nothing when Config is incomplete', () => {
  const env = roundEnv();
  env.ss.getSheetByName('Config').data.find((r) => r[0] === 'closes')[1] = '';
  at(env, '2027-02-01');
  assert.equal(env.ctx.sendReminders(), 0);
  assert.equal(env.ctx.closeRound(), 0);
  assert.equal(env.mail.length, 0);
});

test('installTriggers creates one daily Sydney trigger per job and removes duplicates', () => {
  const env = makeEnv();
  env.ctx.ScriptApp.newTrigger('somethingElse').timeBased().everyDays(1).atHour(3).inTimezone('UTC').create();
  env.ctx.installTriggers();
  env.ctx.installTriggers();
  env.ctx.ScriptApp.newTrigger('closeRound').timeBased().everyDays(1).atHour(5).create();
  env.ctx.installTriggers();
  const specs = env.triggers.map((t) => t.spec).sort((a, b) => a.handler.localeCompare(b.handler));
  assert.deepEqual(specs, [
    { handler: 'closeRound', everyDays: 1, hour: 1, tz: 'Australia/Sydney' },
    { handler: 'sendReminders', everyDays: 1, hour: 9, tz: 'Australia/Sydney' },
    { handler: 'somethingElse', everyDays: 1, hour: 3, tz: 'UTC' }
  ]);
});

function regexFromFormula(formula) {
  const m = /REGEXEXTRACT\(Orders!\$H\$2:\$H,"((?:[^"]|"")*)"\)/.exec(formula);
  assert.ok(m, 'formula has a REGEXEXTRACT literal: ' + formula);
  return new RegExp(m[1].replace(/""/g, '"'));
}

test('setup builds Summary rows per sku and size with formulas following the Config round', () => {
  const env = setupEnv();
  const summary = env.ss.getSheetByName('Summary');
  assert.deepEqual(summary.data[0].slice(0, 4), ['sku', 'size', 'name', 'Paid qty']);
  assert.equal(summary.data[0][5], 'Round');
  assert.equal(summary.data[0][6], '=IFERROR(INDEX(Config!B:B,MATCH("round",Config!A:A,0)),"")');
  assert.deepEqual(summary.data.slice(1, 4).map((r) => r[5]), ['Paid orders', 'Paid total', 'Unpaid orders']);
  const body = summary.data.slice(1).filter((r) => r[0]);
  assert.equal(body.length, 14);
  assert.deepEqual(body.map((r) => r[0] + '/' + r[1]).slice(0, 2), ['shirt/XS', 'shirt/S']);
  assert.deepEqual(body[12].slice(0, 3), ['hat', 'One size', 'SHR Hat']);
  const formula = body[8][3];
  assert.equal(body[8][0] + '/' + body[8][1], 'singlet/M');
  assert.match(formula, /^=SUMPRODUCT\(\(Orders!\$C\$2:\$C=\$G\$1\)\*ISNUMBER\(MATCH\(Orders!\$K\$2:\$K,\{"Paid","Ordered","Collected"\},0\)\)\*IFERROR\(VALUE\(REGEXEXTRACT\(/);

  // The formula's regex must read qty for exactly this sku+size from the Items JSON doPost writes.
  const re = regexFromFormula(formula);
  const json = (items) => env.ctx.formatItemsJson(env.ctx.validateOrder(goodOrder({ items }),
    env.ctx.parseProducts(env.ss.getSheetByName('Products').data.slice(1)),
    { round: 'R', open: true, closes: '2027-01-20' }, '2027-01-10').order.lines);
  assert.equal(json([{ sku: 'shirt', size: 'M', qty: 4 }, { sku: 'singlet', size: 'M', qty: 3 }]).match(re)[1], '3');
  assert.equal(json([{ sku: 'singlet', size: 'L', qty: 2 }]).match(re), null);
  assert.equal(json([{ sku: 'shirt', size: 'M', qty: 2 }]).match(re), null);
  assert.equal(json([{ sku: 'singlet', size: 'M', qty: 10 }]).match(re)[1], '10');
  const hatRe = regexFromFormula(body[12][3]);
  assert.equal(json([{ sku: 'hat', size: 'One size', qty: 2 }]).match(hatRe)[1], '2');
});

test('Summary formulas escape regex characters and rebuild when Products change', () => {
  const env = setupEnv();
  const f = env.ctx.paidQtyFormula('cap+', 'S/M (kids)', '$G$1');
  const re = regexFromFormula(f);
  assert.ok(re.test('[{"sku":"cap+","size":"S/M (kids)","qty":7,"price":1}]'));
  assert.ok(!re.test('[{"sku":"capp","size":"S/M (kids)","qty":7,"price":1}]'));

  const products = env.ss.getSheetByName('Products');
  products.data[1][3] = 'S,M';
  env.ctx.setup();
  const body = env.ss.getSheetByName('Summary').data.slice(1).filter((r) => r[0]);
  assert.equal(body.length, 10);
  assert.equal(env.ss.getSheetByName('Summary').data[1][5], 'Paid orders', 'round box kept');
});

test('rowToOrder survives bad Items JSON and removed products', () => {
  const { ctx } = makeEnv();
  const row = ['SHR-0009', new Date(), 'R', 'A', 'a@example.com', '0400000000', '', 'not json', 12, 'transfer', 'Unpaid', ''];
  const o = ctx.rowToOrder(row, {});
  assert.equal(o.lines.length, 0);
  assert.equal(o.total, 12);
  row[7] = '[{"sku":"gone","size":"M","qty":2,"price":6}]';
  assert.equal(ctx.rowToOrder(row, {}).lines[0].name, 'gone');
});
