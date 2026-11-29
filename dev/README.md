# Local development tools

Nothing in `dev/` is published: `dev` and `_config.dev.yml` are listed under `exclude:` in `_config.yml`.

## Mock merch order endpoint

`dev/mock_merch_endpoint.py` stands in for the Google Apps Script web app so the `/shop/` page can be tested without a Google account. It uses only the Python 3 standard library (3.9 or newer).

It follows the API contract in the merch design and validates orders exactly like `validateOrder` in `apps-script/Code.gs` (same rules, same order of checks, same error messages):

- `POST` with `Content-Type: text/plain;charset=utf-8` and a JSON body `{name, email, phone, payMethod, items: [{sku, size, qty}], website}`.
- Responds `{"ok": true, "orderId": "SHR-0001", "total": 85}` or `{"ok": false, "error": "message"}`, always with `Access-Control-Allow-Origin: *`.
- Rejects a filled `website` honeypot (checked first), then a closed round, then a missing or invalid name, email or phone (8 to 15 digits), a `payMethod` other than `transfer` or `in_person`, more than 20 lines, unknown skus, sizes that do not match exactly (case-sensitive), and quantities that are not whole numbers from 1 to 10.
- Merges duplicate sku+size lines and rejects a merged quantity over 10.
- Ignores any prices the client sends and recomputes the total from its own product list.

The product list matches the Products tab that the Apps Script `setup()` seeds (placeholder values):

| sku | name | price | sizes |
| --- | --- | --- | --- |
| shirt | SHR Shirt | $45 | XS, S, M, L, XL, XXL |
| singlet | SHR Singlet | $35 | XS, S, M, L, XL, XXL |
| hat | SHR Hat | $30 | One size |
| socks | SHR Socks | $15 | One size |

At startup the mock compares this list with `_merch/*.md` and prints a `catalogue mismatch` warning for any sku, price or size that differs between the shop page and the server.

Orders are kept in memory only (and optionally appended to a JSONL file with `--log`). No email is sent.

## Run the site against the mock

In one terminal, from the repo root:

```bash
python3 dev/mock_merch_endpoint.py            # listens on http://127.0.0.1:8787
```

In another terminal:

```bash
bundle exec jekyll serve --config _config.yml,_config.dev.yml
```

`_config.dev.yml` sets `merch_endpoint_override: "http://localhost:8787"`, which the shop page uses instead of `_data/merch.yml` `endpoint`. Open <http://localhost:4000/shop/>. Restart `jekyll serve` after changing either config file.

## Simulating problems

Start-up flags (`python3 dev/mock_merch_endpoint.py --help` lists all):

| Flag | Effect |
| --- | --- |
| `--closed` | Like Config `open` = FALSE: every order gets `{"ok": false, "error": "Pre-orders are closed at the moment."}` |
| `--closes 2026-01-01` | Closed after this date in Sydney time; the date itself is still open (default `2027-01-20`, the placeholder round close; `--closes ''` disables) |
| `--error server` | `{"ok": false, "error": "..."}` for every order |
| `--error http500` | HTTP 500 with an HTML body |
| `--error badjson` | HTTP 200 with an HTML (non-JSON) body |
| `--error drop` | Closes the connection without answering, so `fetch` rejects like a network error |
| `--delay 5` | Waits 5 seconds before answering each order (test the "sending" state and double submits) |
| `--rate-limit` | Like production: at most 3 orders per email address per 10 minutes |
| `--start-id 42` | First order ID is `SHR-0042` |
| `--strict-preflight` | Answers `OPTIONS` with 405, like a server that cannot handle CORS preflights |
| `--log orders.jsonl` | Appends accepted orders to a file |

You can also change these while the mock runs, without restarting:

```bash
curl 'http://localhost:8787/__mock/set?closed=1'
curl 'http://localhost:8787/__mock/set?closed=0&error=http500&delay=2'
curl 'http://localhost:8787/__mock/set?closes=2026-01-01'            # round closed by date
curl 'http://localhost:8787/__mock/set?rateLimit=1'
curl 'http://localhost:8787/__mock/set?error=none&delay=0&reset=1'   # reset also clears stored orders
curl 'http://localhost:8787/__mock/state'                             # current flags and products
curl 'http://localhost:8787/__mock/orders'                            # orders received so far
```

To test a real network failure, stop the mock (Ctrl+C) and submit an order.

The real endpoint never receives a CORS preflight because a `text/plain` POST is a "simple" request. If the mock logs `WARNING: received a CORS preflight`, the shop script is sending a header or content type the Apps Script endpoint will not accept. A `Content-Type` other than `text/plain` gets HTTP 415 from the mock for the same reason.

## Example request

```bash
curl -s http://localhost:8787 \
  -H 'Content-Type: text/plain;charset=utf-8' \
  -d '{"name":"Test Runner","email":"runner@example.org","phone":"0400 000 000","payMethod":"transfer","items":[{"sku":"singlet","size":"M","qty":2},{"sku":"socks","size":"One size","qty":1}],"website":""}'
# {"ok": true, "orderId": "SHR-0001", "total": 85}
```

## Tests

```bash
python3 -m unittest discover -s dev -v
python3 dev/check_mock_parity.py   # needs Node.js and apps-script/Code.gs
```

`check_mock_parity.py` sends the same order bodies through `validateOrder` in `apps-script/Code.gs` and through the mock, and fails if any result or error message differs. Run it after changing the backend validation, prices or sizes, and update the mock to match.
