# SHR merch pre-order backend (Google Apps Script)

This folder holds the backend for the `/shop/` pre-order page. It is a Google Apps Script web app bound to a Google Sheet. It is kept in the repo for version control only: Jekyll does not publish it (`apps-script` is listed under `exclude:` in `_config.yml`), and GitHub Pages never runs it.

| File | Purpose |
| --- | --- |
| `Code.gs` | The whole backend: `doPost` (order endpoint), `setup()`, email templates |
| `appsscript.json` | Optional project manifest (Sydney time zone, V8, web app settings) |
| `tests/code.test.js` | Dependency-free tests with fake Apps Script services. Run `node --test apps-script/tests/*.test.js` (Node 18+). Not needed in Google. |

## What it does

The shop page POSTs each order as JSON (`Content-Type: text/plain;charset=utf-8`). `doPost`:

1. Rejects the request if the hidden `website` field is filled, the round is closed (`open` is FALSE or today in Sydney is after `closes`), a sku is unknown or inactive, a size is not in the Products tab, a quantity is outside 1–10, or name, email, phone or payment method is missing or invalid.
2. Ignores any prices sent by the browser and computes the total from the Products tab.
3. Limits each email address to 3 orders per 10 minutes.
4. Takes a lock, allocates the next order ID (`SHR-0001`, `SHR-0002`, …) and appends a row to Orders with status `Unpaid`.
5. Emails the member (order breakdown, payment instructions, pay-by date, the "unpaid orders won't be ordered" rule, collection info) and sends a copy to the club email.
6. Returns `{ "ok": true, "orderId": "SHR-0042", "total": 85 }` or `{ "ok": false, "error": "..." }`.

If sending email fails, the order is still saved and the error is written in its Notes cell so the club can follow up.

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
3. `setup()` creates the **Orders**, **Products**, **Config** and **Summary** tabs with headers, sets the spreadsheet time zone to Sydney, and seeds placeholder Products and Config rows. Running it again is safe: it never overwrites existing rows.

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

- **Email quota:** a free Gmail account can send to about 100 recipients a day from Apps Script; Google Workspace accounts get more. Each order uses 2 (member + club copy).
- **Rate limit:** 3 orders per email address per 10 minutes, kept in the script cache.
- **Concurrency:** the script lock means two orders submitted at the same moment always get different IDs. If the lock is busy for 30 seconds, the member sees "The shop is busy. Please try again in a moment."
- **Timestamps** in Orders use the spreadsheet time zone (Sydney after `setup()`).
- **Items JSON** stores each line as `{"sku","size","qty","price"}` in that key order; the Summary tab formulas rely on it.
