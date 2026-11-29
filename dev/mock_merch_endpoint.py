#!/usr/bin/env python3
"""Local mock of the SHR merch Apps Script endpoint.

Standard library only. Implements the API contract from the merch design:
POST with Content-Type text/plain, JSON body
  {name, email, phone, payMethod, items: [{sku, size, qty}], website}
and responds with {ok: true, orderId, total} or {ok: false, error}.

Run `python3 dev/mock_merch_endpoint.py --help` for flags. See dev/README.md.
"""

import argparse
import datetime as dt
import json
import re
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_MERCH_DIR = REPO_ROOT / "_merch"

APPAREL_SIZES = ["XS", "S", "M", "L", "XL", "XXL"]
# Placeholder catalogue; matches the Products tab that apps-script setup() seeds.
BUILTIN_PRODUCTS = {
    "shirt": {"title": "SHR Shirt", "price": 45, "sizes": APPAREL_SIZES},
    "singlet": {"title": "SHR Singlet", "price": 35, "sizes": APPAREL_SIZES},
    "hat": {"title": "SHR Hat", "price": 30, "sizes": ["One size"]},
    "socks": {"title": "SHR Socks", "price": 15, "sizes": ["One size"]},
}
DEFAULT_ROUND = "Summer 2027"
DEFAULT_CLOSES = dt.date(2027, 1, 20)

PAY_METHODS = ("transfer", "in_person")
QTY_MIN, QTY_MAX = 1, 10
# Limits and patterns copied from apps-script/Code.gs so the mock rejects what production rejects.
MAX_LINES = 20
MAX_BODY_BYTES = 10_000
EMAIL_RE = re.compile(r'^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]{2,}$')
PHONE_RE = re.compile(r"^[0-9+()\s.-]+$")
CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
RATE_LIMIT_MAX = 3
RATE_LIMIT_WINDOW = 600
ERROR_MODES = ("none", "server", "http500", "badjson", "drop")


class OrderError(Exception):
    pass


# --------------------------------------------------------------------------
# Catalogue loading
# --------------------------------------------------------------------------

def _front_matter(text):
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return None
    for i in range(1, len(lines)):
        if lines[i].strip() == "---":
            return lines[1:i]
    return None


def _scalar(value):
    value = value.split(" #", 1)[0].strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
        return value[1:-1]
    return value


def _parse_list(value):
    value = value.strip()
    if not (value.startswith("[") and value.endswith("]")):
        return None
    inner = value[1:-1].strip()
    if not inner:
        return []
    return [_scalar(part) for part in inner.split(",")]


def parse_merch_file(text):
    """Return (sku, product) from a _merch/*.md file, or None if it is not a product.

    Only reads the top-level keys the mock needs (sku, title, price, sizes,
    hidden, active); sizes may be a flow list or a block list.
    """
    fm = _front_matter(text)
    if fm is None:
        return None
    data, i = {}, 0
    while i < len(fm):
        line = fm[i]
        m = re.match(r"^([A-Za-z_][\w-]*):\s*(.*)$", line)
        i += 1
        if not m:
            continue
        key, raw = m.group(1), m.group(2)
        if key == "sizes":
            items = _parse_list(raw) if raw.strip() else None
            if items is None:
                items = []
                while i < len(fm) and re.match(r"^\s+-\s+", fm[i]):
                    items.append(_scalar(re.sub(r"^\s+-\s+", "", fm[i])))
                    i += 1
            data["sizes"] = items
        elif raw.strip():
            data[key] = _scalar(raw)
    if "sku" not in data or "price" not in data:
        return None
    if str(data.get("hidden", "")).lower() == "true" or str(data.get("active", "true")).lower() == "false":
        return None
    price = float(data["price"])
    product = {
        "title": data.get("title", data["sku"]),
        "price": int(price) if price.is_integer() else price,
        "sizes": data.get("sizes") or ["One size"],
    }
    return data["sku"], product


def read_merch_dir(merch_dir):
    """Products declared in _merch/*.md, or {} if the directory is missing or unreadable."""
    merch_dir = Path(merch_dir)
    products = {}
    if not merch_dir.is_dir():
        return products
    try:
        for path in sorted(merch_dir.glob("*.md")):
            parsed = parse_merch_file(path.read_text(encoding="utf-8"))
            if parsed:
                products[parsed[0]] = parsed[1]
    except (OSError, ValueError) as exc:
        print(f"[mock] could not read {merch_dir}: {exc}", file=sys.stderr)
        return {}
    return products


def catalogue_mismatches(site, server):
    """Differences between the shop page catalogue and the server catalogue."""
    problems = []
    for sku in sorted(set(site) - set(server)):
        problems.append(f"sku {sku!r} is on the shop page but not in the server Products list")
    for sku in sorted(set(server) - set(site)):
        problems.append(f"sku {sku!r} is in the server Products list but not on the shop page")
    for sku in sorted(set(site) & set(server)):
        a, b = site[sku], server[sku]
        if a["price"] != b["price"]:
            problems.append(f"{sku}: shop price {a['price']} != server price {b['price']}")
        if list(a["sizes"]) != list(b["sizes"]):
            problems.append(f"{sku}: shop sizes {a['sizes']} != server sizes {b['sizes']}")
    return problems


# --------------------------------------------------------------------------
# Order validation (mirrors the server rules in the design)
# --------------------------------------------------------------------------

def _parse_qty(value):
    # Same rule as parseQty in apps-script/Code.gs: an integer, or a string of up to 3 digits.
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, str) and re.fullmatch(r"\s*\d{1,3}\s*", value):
        return int(value)
    return None


def validate_order(body, products, closed_error=None):
    """Validate a parsed request body. Returns (clean_order, total) or raises OrderError.

    Mirrors validateOrder in apps-script/Code.gs: honeypot, then the round,
    then fields and items, in that order. Any client-sent prices are ignored;
    the total is recomputed from `products`. Sizes match exactly
    (case-sensitive, surrounding spaces trimmed). Duplicate sku+size lines are
    merged and the merged quantity must still be within QTY_MIN..QTY_MAX.
    """
    if not isinstance(body, dict):
        raise OrderError("Invalid request.")
    honeypot = body.get("website")
    if honeypot is not None and str(honeypot).strip():
        raise OrderError("Your order could not be submitted.")
    if closed_error:
        raise OrderError(closed_error)

    name = body.get("name")
    name = re.sub(r"\s+", " ", name).strip() if isinstance(name, str) else ""
    if not name or len(name) > 100 or CONTROL_RE.search(name):
        raise OrderError("Please enter your name.")

    email = body.get("email")
    email = email.strip() if isinstance(email, str) else ""
    if not email or len(email) > 254 or not EMAIL_RE.match(email):
        raise OrderError("Please enter a valid email address.")

    phone = body.get("phone")
    phone = phone.strip() if isinstance(phone, str) else ""
    digits = len(re.sub(r"\D", "", phone))
    if not phone or len(phone) > 30 or not PHONE_RE.match(phone) or not 8 <= digits <= 15:
        raise OrderError("Please enter a valid phone number.")

    pay = body.get("payMethod")
    if pay not in PAY_METHODS:
        raise OrderError("Please choose a payment method.")

    items = body.get("items")
    if not isinstance(items, list) or not items:
        raise OrderError("Your cart is empty.")
    if len(items) > MAX_LINES:
        raise OrderError("Your order has too many lines.")

    merged = {}
    for item in items:
        if not isinstance(item, dict):
            raise OrderError("Invalid item in your cart.")
        sku = item.get("sku").strip() if isinstance(item.get("sku"), str) else ""
        product = products.get(sku)
        if product is None:
            raise OrderError("An item in your cart is no longer available. Please refresh the page and try again.")
        title = product["title"]
        size = item.get("size").strip() if isinstance(item.get("size"), str) else ""
        if size not in product["sizes"]:
            raise OrderError(f"Please choose a valid size for {title}.")
        qty = _parse_qty(item.get("qty"))
        if qty is None or not QTY_MIN <= qty <= QTY_MAX:
            raise OrderError(f"Quantity for {title} must be between {QTY_MIN} and {QTY_MAX}.")
        key = (sku, size)
        if key in merged:
            merged[key]["qty"] += qty
            if merged[key]["qty"] > QTY_MAX:
                raise OrderError(f"Quantity for {title} ({size}) must be between {QTY_MIN} and {QTY_MAX}.")
        else:
            merged[key] = {"sku": sku, "size": size, "qty": qty, "unitPrice": product["price"]}

    clean = list(merged.values())
    cents = sum(round(line["unitPrice"] * 100) * line["qty"] for line in clean)
    total = cents // 100 if cents % 100 == 0 else cents / 100
    order = {"name": name, "email": email, "phone": phone, "payMethod": pay, "items": clean}
    return order, total

def sydney_today():
    try:
        from zoneinfo import ZoneInfo
        return dt.datetime.now(ZoneInfo("Australia/Sydney")).date()
    except Exception:
        return (dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=10)).date()


# --------------------------------------------------------------------------
# HTTP server
# --------------------------------------------------------------------------

class MockState:
    def __init__(self, products, source, closed=False, closes=None, error="none",
                 delay=0.0, rate_limit=False, start_id=1, strict_preflight=False, log_path=None):
        self.products = products
        self.source = source
        self.closed = closed
        self.closes = closes
        self.error = error
        self.delay = delay
        self.rate_limit = rate_limit
        self.next_id = start_id
        self.strict_preflight = strict_preflight
        self.log_path = log_path
        self.orders = []
        self.recent_by_email = {}
        self.lock = threading.Lock()

    def closed_error(self):
        """The backend's closed-round message, or None while the round is open.

        The close date is inclusive: orders are accepted all day on `closes`.
        """
        if self.closed:
            return "Pre-orders are closed at the moment."
        if self.closes and sydney_today() > self.closes:
            when = f"{self.closes:%A} {self.closes.day} {self.closes:%B %Y}"
            return f"Pre-orders for {DEFAULT_ROUND} closed on {when}."
        return None

    def is_closed(self):
        return self.closed_error() is not None

    def public(self):
        return {
            "round": DEFAULT_ROUND,
            "closed": self.closed,
            "closes": self.closes.isoformat() if self.closes else None,
            "effectivelyClosed": self.is_closed(),
            "error": self.error,
            "delay": self.delay,
            "rateLimit": self.rate_limit,
            "nextId": f"SHR-{self.next_id:04d}",
            "productSource": self.source,
            "products": self.products,
            "orderCount": len(self.orders),
        }

    def apply(self, params):
        """Update runtime flags from query parameters (used by /__mock/set)."""
        if "closed" in params:
            self.closed = params["closed"].lower() in ("1", "true", "yes", "on")
        if "error" in params:
            if params["error"] not in ERROR_MODES:
                raise ValueError(f"error must be one of {', '.join(ERROR_MODES)}")
            self.error = params["error"]
        if "delay" in params:
            self.delay = max(0.0, float(params["delay"]))
        if "closes" in params:
            self.closes = dt.date.fromisoformat(params["closes"]) if params["closes"] else None
        if "rateLimit" in params:
            self.rate_limit = params["rateLimit"].lower() in ("1", "true", "yes", "on")
        if params.get("reset") in ("1", "true"):
            self.orders.clear()
            self.recent_by_email.clear()

    def place(self, order, total):
        with self.lock:
            now = time.monotonic()
            key = order["email"].strip().lower()
            recent = [t for t in self.recent_by_email.get(key, []) if now - t < RATE_LIMIT_WINDOW]
            if self.rate_limit and len(recent) >= RATE_LIMIT_MAX:
                raise OrderError("Too many orders from this email address. "
                                 "Please wait a few minutes and try again.")
            self.recent_by_email[key] = recent + [now]
            order_id = f"SHR-{self.next_id:04d}"
            self.next_id += 1
            record = dict(order, orderId=order_id, total=total,
                          timestamp=dt.datetime.now().isoformat(timespec="seconds"), status="Unpaid")
            self.orders.append(record)
        if self.log_path:
            with open(self.log_path, "a", encoding="utf-8") as fh:
                fh.write(json.dumps(record) + "\n")
        return order_id


class Handler(BaseHTTPRequestHandler):
    server_version = "SHRMockMerch/1.0"
    state: MockState = None  # set by make_server

    def log_message(self, fmt, *args):
        if not getattr(self.server, "quiet", False):
            sys.stderr.write("[mock] %s - %s\n" % (self.address_string(), fmt % args))

    def _warn(self, msg):
        if not getattr(self.server, "quiet", False):
            sys.stderr.write(f"[mock] WARNING: {msg}\n")

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")

    def _send(self, status, payload, raw=None):
        body = raw if raw is not None else json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self._cors()
        self.send_header("Content-Type", "application/json; charset=utf-8" if raw is None else "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        # A text/plain POST is a CORS "simple request" and never preflights.
        # Seeing OPTIONS means the client sent a header/type Apps Script cannot handle.
        self._warn("received a CORS preflight (OPTIONS). The real Apps Script endpoint does not "
                   "answer preflights; the client must POST with Content-Type text/plain and no custom headers.")
        if self.state.strict_preflight:
            self._send(405, {"ok": False, "error": "Preflight not supported."})
            return
        self.send_response(204)
        self._cors()
        self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Max-Age", "600")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        url = urlsplit(self.path)
        params = {k: v[-1] for k, v in parse_qs(url.query, keep_blank_values=True).items()}
        if url.path in ("/", "/__mock/state"):
            self._send(200, dict(self.state.public(), ok=True, service="SHR merch mock endpoint"))
        elif url.path == "/__mock/set":
            try:
                self.state.apply(params)
            except ValueError as exc:
                self._send(400, {"ok": False, "error": str(exc)})
                return
            self._send(200, dict(self.state.public(), ok=True))
        elif url.path == "/__mock/orders":
            self._send(200, {"ok": True, "orders": self.state.orders})
        else:
            self._send(404, {"ok": False, "error": "Not found."})

    def do_POST(self):
        state = self.state
        if state.delay:
            time.sleep(state.delay)

        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_BODY_BYTES:
            self.close_connection = True
            self._send(200, {"ok": False, "error": "Your order is too large."})
            return
        raw = self.rfile.read(length) if length else b""

        if state.error == "drop":
            # Close without a response so the browser's fetch rejects (network error).
            self.close_connection = True
            try:
                self.connection.shutdown(2)
            except OSError:
                pass
            return
        if state.error == "http500":
            self._send(500, None, raw=b"<html><body>Internal error (simulated)</body></html>")
            return
        if state.error == "badjson":
            self._send(200, None, raw=b"<html><body>Not JSON (simulated)</body></html>")
            return
        if state.error == "server":
            self._send(200, {"ok": False, "error": "Something went wrong on our side (simulated). Please try again."})
            return

        ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if ctype != "text/plain":
            self._warn(f"Content-Type was {ctype or '(none)'!r}; the contract requires text/plain;charset=utf-8.")
            self._send(415, {"ok": False, "error": "Content-Type must be text/plain."})
            return

        try:
            body = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send(200, {"ok": False, "error": "Invalid request."})
            return

        try:
            order, total = validate_order(body, state.products, state.closed_error())
            order_id = state.place(order, total)
        except OrderError as exc:
            self._send(200, {"ok": False, "error": str(exc)})
            return

        lines = ", ".join(f"{i['qty']} x {i['sku']} ({i['size']})" for i in order["items"])
        if not getattr(self.server, "quiet", False):
            sys.stderr.write(f"[mock] ORDER {order_id} {order['name']} <{order['email']}> "
                             f"{order['payMethod']}: {lines} = ${total}\n")
        self._send(200, {"ok": True, "orderId": order_id, "total": total})


def make_server(state, host="127.0.0.1", port=8787, quiet=False):
    handler = type("BoundHandler", (Handler,), {"state": state})
    server = ThreadingHTTPServer((host, port), handler)
    server.daemon_threads = True
    server.quiet = quiet
    return server


def main(argv=None):
    p = argparse.ArgumentParser(description="Mock SHR merch order endpoint for local testing.")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8787)
    p.add_argument("--merch-dir", default=str(DEFAULT_MERCH_DIR),
                   help="shop catalogue (_merch/*.md) to compare against the server products at startup "
                        "(default: repo _merch/)")
    p.add_argument("--products-from-merch", action="store_true",
                   help="validate orders against --merch-dir instead of the built-in server product list")
    p.add_argument("--closed", action="store_true", help="simulate a closed round")
    p.add_argument("--closes", type=lambda s: dt.date.fromisoformat(s) if s else None,
                   default=DEFAULT_CLOSES, metavar="YYYY-MM-DD",
                   help=f"treat the round as closed after this date, Sydney time "
                        f"(default {DEFAULT_CLOSES.isoformat()}; pass '' to disable)")
    p.add_argument("--error", choices=ERROR_MODES, default="none",
                   help="simulate failures: server={ok:false}, http500=HTTP 500 HTML, "
                        "badjson=200 non-JSON, drop=close the connection (network error)")
    p.add_argument("--delay", type=float, default=0.0, help="seconds to wait before answering each POST")
    p.add_argument("--rate-limit", action="store_true",
                   help=f"like production, accept at most {RATE_LIMIT_MAX} orders per email "
                        f"per {RATE_LIMIT_WINDOW // 60} minutes")
    p.add_argument("--start-id", type=int, default=1, help="first order number (default 1 -> SHR-0001)")
    p.add_argument("--strict-preflight", action="store_true",
                   help="answer OPTIONS with 405, like a server that cannot handle CORS preflights")
    p.add_argument("--log", metavar="FILE", help="append accepted orders to this JSONL file")
    p.add_argument("--quiet", action="store_true")
    args = p.parse_args(argv)

    site_products = read_merch_dir(args.merch_dir)
    if args.products_from_merch and site_products:
        products, source = site_products, args.merch_dir
    else:
        products, source = {k: dict(v) for k, v in BUILTIN_PRODUCTS.items()}, "built-in server list"
    if site_products:
        for problem in catalogue_mismatches(site_products, BUILTIN_PRODUCTS):
            print(f"[mock] WARNING catalogue mismatch: {problem}", file=sys.stderr)
    else:
        print(f"[mock] no products found in {args.merch_dir}; skipping catalogue check", file=sys.stderr)
    state = MockState(products, source, closed=args.closed, closes=args.closes, error=args.error,
                      delay=args.delay, rate_limit=args.rate_limit, start_id=args.start_id,
                      strict_preflight=args.strict_preflight, log_path=args.log)
    server = make_server(state, args.host, args.port, quiet=args.quiet)
    print(f"[mock] SHR merch mock listening on http://{args.host}:{server.server_address[1]}", file=sys.stderr)
    print(f"[mock] products from {source}: " +
          ", ".join(f"{k} ${v['price']} {v['sizes']}" for k, v in products.items()), file=sys.stderr)
    print(f"[mock] closed={state.is_closed()} error={state.error} delay={state.delay}s", file=sys.stderr)
    print("[mock] change flags at runtime: GET /__mock/set?closed=1&error=http500&delay=2 "
          "(inspect: /__mock/state, /__mock/orders)", file=sys.stderr)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
