# SHR merch pre-order backend (Google Apps Script)

This folder holds the backend for the `/shop/` pre-order page. It is a Google Apps Script web app bound to a Google Sheet. It is kept in the repo for version control only: Jekyll does not publish it (`apps-script` is listed under `exclude:` in `_config.yml`), and GitHub Pages never runs it.

| File | Purpose |
| --- | --- |
| `Code.gs` | The whole backend: `doPost` (order endpoint), `setup()`, email templates, `sendReminders`, `closeRound`, `installTriggers`, Summary formulas |
| `appsscript.json` | Optional project manifest (Sydney time zone, V8, web app settings) |
| `tests/` | Dependency-free tests (`code.test.js`, `automation.test.js`) with fake Apps Script services (`fakes.js`). Run `node --test apps-script/tests/*.test.js` (Node 18+). Not needed in Google. |

## What it does

The shop page POSTs each order as JSON (`Content-Type: text/plain;charset=utf-8`). `doPost`:

1. Rejects the request if the hidden `website` field is filled, the round is closed (`open` is FALSE or today in Sydney is after `closes`), a sku is unknown or inactive, a size is not in the Products tab, a quantity is outside 1–10, or name, email, phone or payment method is missing or invalid.
2. Ignores any prices sent by the browser and computes the total from the Products tab.
3. Limits each email address to 3 orders per 10 minutes.
4. Takes a lock, allocates the next order ID (`SHR-0001`, `SHR-0002`, …) and appends a row to Orders with status `Unpaid`.
5. Emails the member (order breakdown, payment instructions, pay-by date, the "unpaid orders won't be ordered" rule, collection info) and sends a copy to the club email.
6. Returns `{ "ok": true, "orderId": "SHR-0042", "total": 85 }` or `{ "ok": false, "error": "..." }`.

If sending email fails, the order is still saved and the error is written in its Notes cell so the club can follow up.

Two daily triggers handle the end of a round: `sendReminders` emails unpaid members 2 days before the close date, and `closeRound` cancels orders that are still unpaid after it. The Summary tab totals paid quantities per sku and size for the supplier order. See sections 5 and 6 below.

## 1. Create the Sheet and the script

1. Sign in to the **club Google account**. Emails are sent from the account that deploys the script.
2. Create a new Google Sheet, for example "SHR Merch Orders".
3. In the Sheet, open **Extensions → Apps Script**. This creates a script bound to the Sheet.
4. Replace the contents of `Code.gs` in the editor with the contents of `apps-script/Code.gs` from this repo. Save.
5. Open **Project Settings** (gear icon) and set **Time zone** to `(GMT+10:00) Sydney`.
   Optional: tick **Show "appsscript.json" manifest file in editor** and paste `apps-script/appsscript.json` instead; it sets the same time zone.

## 2. Run setup()

1. In the editor, choose `setup` in the function dropdown and click **Run**.
2. Approve the permissions prompt (Sheets and sending email as you). Google may warn that the app is unverified; choose **Advanced → Go to (project name)**. This is your own script.
3. `setup()` creates the **Orders**, **Products**, **Config** and **Summary** tabs with headers, sets the spreadsheet time zone to Sydney, seeds placeholder Products and Config rows, and builds the Summary formulas from Products. Running it again is safe: it never overwrites Orders, Products or Config rows (it only rebuilds the Summary rows).

## 3. Fill in Config and Products

Every seeded value is a placeholder. Replace them all before going live.

**Config** (column A is the setting name, column B the value):

| Setting | Example | Notes |
| --- | --- | --- |
| round | `Summer 2027` | Saved on every order. Keep it the same as `round` in `_data/merch.yml`. |
| open | `TRUE` | `FALSE` stops new orders immediately. |
| closes | `2027-01-20` | Last day to order and pay, Sydney time. Use `YYYY-MM-DD` (or `DD/MM/YYYY`). Orders are accepted until the end of this day. Keep it the same as `closes` in `_data/merch.yml`. |
| club email | `shr-merch@example.org` | Placeholder. Gets a copy of every order and is the reply-to address for members. |
| account name, BSB, account, PayID | `000-000`, `payments@example.org` | Placeholders. Real bank details go **only** here, never on the website. Column B is plain text, so leading zeros are kept. |
| collection info | | Shown in every order email. |

If any setting is missing or `closes` is not a valid date, the shop rejects orders (it fails closed).

**Products** (one row per product):

| sku | name | price | sizes | active |
| --- | --- | --- | --- | --- |
| shirt | SHR Shirt | 45 | XS,S,M,L,XL,XXL | ☑ |
| singlet | SHR Singlet | 35 | XS,S,M,L,XL,XXL | ☑ |
| hat | SHR Hat | 30 | One size | ☑ |
| socks | SHR Socks | 15 | One size | ☑ |

- `sku` must match the `sku` in the site's `_merch/<slug>.md` file exactly.
- `sizes` is a comma-separated list. Each size must match the site's `sizes` list exactly, including case (`One size` is not `one size`).
- `price` is what members are charged; the server never trusts the price shown on the site. Keep the site's `price` the same so the cart total matches the email.
- Untick `active` to stop selling a product without deleting its row.

**Orders**: leave the header row alone. After payment arrives, change the order's **Status** from `Unpaid` to `Paid` (then `Ordered`, `Collected`, or `Cancelled`). Do not edit the Order ID column; new IDs continue from the highest existing one.

## 4. Deploy as a web app

1. Click **Deploy → New deployment**. Under **Select type** choose **Web app**.
2. **Description:** for example "Merch orders v1".
3. **Execute as:** `Me (club account)`.
4. **Who has access:** `Anyone`.
5. Click **Deploy** and copy the **Web app URL**. It ends in `/exec`.
6. Open the URL in a browser. You should see `{"ok":false,"error":"Send orders to this URL with POST."}`, which means the deployment is live.
7. Put the URL in `_data/merch.yml` in the site repo and commit it:
   ```yaml
   endpoint: "https://script.google.com/macros/s/XXXX/exec"
   ```
   The URL is not a secret (anyone can see it in the page source), but only the Sheet owner can read the orders.

## 5. Install the daily triggers

Reminders and round closing run on their own once the triggers are installed.

1. In the editor, choose `installTriggers` and click **Run** (approve the extra permission the first time).
2. Check **Triggers** (alarm-clock icon): there should be exactly one `sendReminders` trigger (daily, around 9am) and one `closeRound` trigger (daily, around 1am), both on Sydney time.

Running `installTriggers` again is safe: it deletes any existing `sendReminders`/`closeRound` triggers first, so you never end up with duplicates. Triggers belong to the account that installs them and send email from it, so install them from the club account.

What the triggers do:

- **`sendReminders`** (daily): from 2 days before `closes` until the close date, emails each `Unpaid` order of the current Config round a payment reminder (items, total, payment instructions, the unpaid rule) and writes `Reminder sent YYYY-MM-DD` in its Notes. An order with that note is never reminded again. Orders placed on the day the trigger runs are reminded the next day. If a run is missed or the mail quota runs out, the next day's run catches up, until the close date.
- **`closeRound`** (daily): once the close date has passed (from the next day, Sydney time), sets every `Unpaid` order of the current round to `Cancelled`, adds `Cancelled unpaid YYYY-MM-DD` to Notes, emails the member a short cancellation notice, and sends the club one email listing the cancelled orders. Orders that are `Paid` (or later) or belong to another round are never touched. Running it again does nothing because no `Unpaid` orders remain. If the mail quota runs out, the remaining orders stay `Unpaid` until the next run.

You can also run either function by hand from the editor; they only act inside the windows above.

## 6. Summary tab (the supplier order)

`setup()` builds the Summary tab from the Products tab: one row per sku and size, with a live formula in **Paid qty**. Cells F1:G4 show the current round (read from Config), the number of paid orders, the paid total and the number of unpaid orders.

- "Paid" means status `Paid`, `Ordered` or `Collected`, so quantities don't drop when you mark orders as ordered or collected. `Unpaid` and `Cancelled` orders are never counted.
- The formulas follow the `round` in Config, so changing the round switches the Summary to the new round with no edits.
- After adding, removing or renaming products or sizes, run `setup()` (or `refreshSummary`) again to rebuild the rows.
- The formulas read the Items JSON column, so don't edit Items JSON by hand. To change an order, cancel it and ask the member to order again.

## Running a round end to end

1. **Before opening:** set `round`, `closes` and `open` = `TRUE` in Config, and check Products (prices, sizes, `active`). In the site repo, set the same `round` and `closes` and `open: true` in `_data/merch.yml`, check that the `_merch` skus, sizes and prices match the Products tab, and push to `master`. Run `setup()` if products changed, and confirm that the triggers are installed.
2. **While open:** orders arrive as `Unpaid` rows, and the club gets a copy of each. When a bank transfer arrives (matched by the `SHR-####` reference) or someone pays in person, change that order's Status to `Paid`. The Summary tab updates as you go.
3. **2 days before close:** `sendReminders` emails everyone still `Unpaid`, then catches any new unpaid orders on the following days up to the close date.
4. **Close date:** the shop accepts orders until the end of this day (Sydney time). The site also shows the shop as closed after this date. Mark any last payments as `Paid` before the next morning's `closeRound` run.
5. **Day after close:** `closeRound` cancels the remaining `Unpaid` orders and emails those members, and the club gets the list. If a member proves they paid, set their order back to `Paid`; it is counted again in the Summary.
6. **Order from the supplier:** use the Summary tab's Paid qty column. Then set those orders' Status to `Ordered`.
7. **Collection:** when stock arrives, hand orders out at a Tuesday run and set each to `Collected`.
8. **Between rounds:** set `open` to `FALSE` in Config and `open: false` in `_data/merch.yml`. For the next round, change `round` and `closes` in both places; old orders stay in the sheet under their own round name and are ignored by the automation and the Summary.
## Updating the script (redeploying)

Saving `Code.gs` does **not** change what the live URL runs. After editing:

1. Click **Deploy → Manage deployments**.
2. Select the existing web app deployment and click the pencil (**Edit**).
3. Under **Version**, choose **New version**, then **Deploy**.

This keeps the same `/exec` URL, so `_data/merch.yml` does not change. Creating a *new deployment* instead gives a new URL, which you would then have to copy into `_data/merch.yml`.

Copy any change back into `apps-script/Code.gs` in the repo so the two stay in sync.

## Testing a deployment

From a terminal (replace the URL):

```bash
curl -L -H 'Content-Type: text/plain;charset=utf-8' \
  -d '{"name":"Test Runner","email":"you@example.com","phone":"0400 000 000","payMethod":"transfer","items":[{"sku":"singlet","size":"M","qty":1}],"website":""}' \
  'https://script.google.com/macros/s/XXXX/exec'
```

You should get `{"ok":true,"orderId":"SHR-0001","total":35}`, a new Orders row and two emails. Delete test rows (or mark them `Cancelled`) before the round starts.

## Limits and notes

- **Email quota:** a free Gmail account can send to about 100 recipients a day from Apps Script; Google Workspace accounts get more. Each order uses 2 (member + club copy), each reminder or cancellation uses 1, and `closeRound` uses 1 more for the club list. Reminders and cancellations stop when the quota runs out and continue on the next daily run.
- **Rate limit:** 3 orders per email address per 10 minutes, kept in the script cache.
- **Concurrency:** the script lock means two orders submitted at the same moment always get different IDs. If the lock is busy for 30 seconds, the member sees "The shop is busy. Please try again in a moment."
- **Timestamps** in Orders use the spreadsheet time zone (Sydney after `setup()`).
- **Items JSON** stores each line as `{"sku","size","qty","price"}` in that key order; the Summary tab formulas rely on it.
