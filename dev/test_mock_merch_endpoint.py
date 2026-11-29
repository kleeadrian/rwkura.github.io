"""Tests for dev/mock_merch_endpoint.py. Run: python3 -m unittest discover -s dev -v"""

import http.client
import json
import sys
import threading
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import mock_merch_endpoint as mock  # noqa: E402


def good_order(**overrides):
    body = {
        "name": "Test Runner", "email": "runner@example.org", "phone": "0400 000 000",
        "payMethod": "transfer", "items": [{"sku": "singlet", "size": "M", "qty": 2}], "website": "",
    }
    body.update(overrides)
    return body


class ValidateOrderTests(unittest.TestCase):
    products = mock.BUILTIN_PRODUCTS

    def check_error(self, body, fragment):
        with self.assertRaises(mock.OrderError) as ctx:
            mock.validate_order(body, self.products)
        self.assertIn(fragment, str(ctx.exception))

    def test_valid_order_total_recomputed(self):
        body = good_order(items=[{"sku": "singlet", "size": "M", "qty": 2, "price": 1},
                                 {"sku": "socks", "size": "One size", "qty": 1}])
        order, total = mock.validate_order(body, self.products)
        self.assertEqual(total, 85)
        self.assertEqual(len(order["items"]), 2)

    def test_server_products(self):
        self.assertEqual({k: (v["title"], v["price"], v["sizes"]) for k, v in self.products.items()}, {
            "shirt": ("SHR Shirt", 45, ["XS", "S", "M", "L", "XL", "XXL"]),
            "singlet": ("SHR Singlet", 35, ["XS", "S", "M", "L", "XL", "XXL"]),
            "hat": ("SHR Hat", 30, ["One size"]),
            "socks": ("SHR Socks", 15, ["One size"]),
        })

    def test_honeypot(self):
        self.check_error(good_order(website="http://spam"), "could not be submitted")

    def test_honeypot_checked_before_closed_round(self):
        with self.assertRaises(mock.OrderError) as ctx:
            mock.validate_order(good_order(website="x"), self.products, closed_error="closed")
        self.assertIn("could not be submitted", str(ctx.exception))
        with self.assertRaises(mock.OrderError) as ctx:
            mock.validate_order(good_order(), self.products, closed_error="Pre-orders are closed")
        self.assertIn("closed", str(ctx.exception))

    def test_required_fields(self):
        self.check_error(good_order(name="  "), "name")
        self.check_error(good_order(name="x" * 101), "name")
        self.check_error(good_order(email="not-an-email"), "email")
        self.check_error(good_order(email="a@b.c"), "email")
        self.check_error(good_order(phone=""), "phone")
        self.check_error(good_order(phone="1234567"), "phone")
        self.check_error(good_order(phone="0400 000 00x"), "phone")
        self.check_error(good_order(phone="1" * 16), "phone")
        mock.validate_order(good_order(phone="+61 (2) 9000-0000"), self.products)

    def test_pay_method(self):
        self.check_error(good_order(payMethod="cash"), "payment method")
        mock.validate_order(good_order(payMethod="in_person"), self.products)

    def test_items(self):
        self.check_error(good_order(items=[]), "empty")
        self.check_error(good_order(items=[{"sku": "mug", "size": "M", "qty": 1}]), "no longer available")
        self.check_error(good_order(items=[{"sku": "hat", "size": "One size", "qty": 1}] * 21), "too many lines")
        mock.validate_order(good_order(items=[{"sku": " hat ", "size": " One size ", "qty": 1}]), self.products)
        self.check_error(good_order(items=[{"sku": "hat", "size": "M", "qty": 1}]), "size")
        self.check_error(good_order(items=[{"sku": "singlet", "size": "m", "qty": 1}]), "size")

    def test_qty_bounds_and_type(self):
        for qty in (0, 11, -1, 1.5, "1.5", "", "abc", True, None):
            with self.subTest(qty=qty):
                self.check_error(good_order(items=[{"sku": "shirt", "size": "S", "qty": qty}]), "Quantity")
        for qty in (1, 10, "2", " 3 "):
            mock.validate_order(good_order(items=[{"sku": "shirt", "size": "S", "qty": qty}]), self.products)

    def test_duplicate_lines_merged(self):
        order, total = mock.validate_order(good_order(items=[
            {"sku": "shirt", "size": "S", "qty": 4}, {"sku": "shirt", "size": "S", "qty": 6},
            {"sku": "shirt", "size": "M", "qty": 1}]), self.products)
        self.assertEqual([(i["size"], i["qty"]) for i in order["items"]], [("S", 10), ("M", 1)])
        self.assertEqual(total, 11 * 45)

    def test_merged_qty_over_limit(self):
        self.check_error(good_order(items=[{"sku": "shirt", "size": "S", "qty": 6},
                                           {"sku": "shirt", "size": "S", "qty": 5}]), "(S) must be between 1 and 10")


class MerchFileParsingTests(unittest.TestCase):
    def test_flow_and_block_sizes(self):
        flow = '---\ntitle: "SHR Singlet"\nsku: "singlet"\nprice: 35\nsizes: ["XS","S", "M"]\n---\nBody\n'
        block = "---\ntitle: SHR Hat\nsku: hat\nprice: 30.0\nsizes:\n  - One size\n---\n"
        self.assertEqual(mock.parse_merch_file(flow), ("singlet", {"title": "SHR Singlet", "price": 35,
                                                                   "sizes": ["XS", "S", "M"]}))
        self.assertEqual(mock.parse_merch_file(block), ("hat", {"title": "SHR Hat", "price": 30,
                                                                "sizes": ["One size"]}))
        self.assertIsNone(mock.parse_merch_file("---\nsku: x\nprice: 1\nhidden: true\n---\n"))

    def test_mismatch_report(self):
        site = {"shirt": {"title": "x", "price": 40, "sizes": ["S"]}}
        problems = mock.catalogue_mismatches(site, mock.BUILTIN_PRODUCTS)
        self.assertTrue(any("price 40" in p for p in problems))
        self.assertTrue(any("'hat'" in p for p in problems))


class ServerTests(unittest.TestCase):
    def setUp(self):
        self.state = mock.MockState({k: dict(v) for k, v in mock.BUILTIN_PRODUCTS.items()}, "test")
        self.server = mock.make_server(self.state, port=0, quiet=True)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def request(self, method, path, body=None, ctype="text/plain;charset=utf-8"):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        headers = {"Content-Type": ctype} if body is not None else {}
        data = json.dumps(body).encode() if isinstance(body, dict) else body
        conn.request(method, path, body=data, headers=headers)
        resp = conn.getresponse()
        raw = resp.read()
        conn.close()
        return resp, raw

    def post(self, body, **kw):
        resp, raw = self.request("POST", "/", body, **kw)
        return resp, json.loads(raw)

    def test_success_and_sequential_ids(self):
        resp, data = self.post(good_order())
        self.assertEqual(resp.status, 200)
        self.assertEqual(resp.getheader("Access-Control-Allow-Origin"), "*")
        self.assertEqual(data, {"ok": True, "orderId": "SHR-0001", "total": 70})
        _, data = self.post(good_order(email="other@example.org"))
        self.assertEqual(data["orderId"], "SHR-0002")

    def test_validation_error_shape(self):
        resp, data = self.post(good_order(payMethod="bitcoin"))
        self.assertEqual(resp.status, 200)
        self.assertFalse(data["ok"])
        self.assertIsInstance(data["error"], str)
        self.assertEqual(set(data), {"ok", "error"})

    def test_wrong_content_type(self):
        resp, data = self.post(good_order(), ctype="application/json")
        self.assertEqual(resp.status, 415)
        self.assertFalse(data["ok"])

    def test_bad_json(self):
        resp, data = self.post(b"{not json")
        self.assertFalse(data["ok"])

    def test_options(self):
        resp, _ = self.request("OPTIONS", "/")
        self.assertEqual(resp.status, 204)
        self.assertEqual(resp.getheader("Access-Control-Allow-Origin"), "*")

    def test_closed_flag_and_closes_date(self):
        self.request("GET", "/__mock/set?closed=1")
        _, data = self.post(good_order())
        self.assertEqual(data, {"ok": False, "error": "Pre-orders are closed at the moment."})
        self.request("GET", "/__mock/set?closed=0&closes=2000-01-01")
        _, data = self.post(good_order())
        self.assertEqual(data["error"], "Pre-orders for Summer 2027 closed on Saturday 1 January 2000.")
        self.request("GET", "/__mock/set?closes=" + mock.sydney_today().isoformat())
        _, data = self.post(good_order())
        self.assertTrue(data["ok"], "the close date itself is still open")
        self.request("GET", "/__mock/set?closes=2999-01-01")
        _, data = self.post(good_order())
        self.assertTrue(data["ok"])

    def test_error_modes(self):
        self.request("GET", "/__mock/set?error=server")
        _, data = self.post(good_order())
        self.assertFalse(data["ok"])
        self.request("GET", "/__mock/set?error=http500")
        resp, raw = self.request("POST", "/", good_order(), "text/plain")
        self.assertEqual(resp.status, 500)
        self.request("GET", "/__mock/set?error=badjson")
        resp, raw = self.request("POST", "/", good_order(), "text/plain")
        self.assertEqual(resp.status, 200)
        self.assertRaises(ValueError, json.loads, raw)
        self.request("GET", "/__mock/set?error=drop")
        with self.assertRaises((http.client.HTTPException, ConnectionError)):
            self.request("POST", "/", good_order(), "text/plain")
        resp, _ = self.request("GET", "/__mock/set?error=nope")
        self.assertEqual(resp.status, 400)

    def test_rate_limit(self):
        self.request("GET", "/__mock/set?rateLimit=1")
        for _ in range(3):
            self.assertTrue(self.post(good_order())[1]["ok"])
        _, data = self.post(good_order(email="RUNNER@example.org"))
        self.assertIn("Too many", data["error"])
        self.assertTrue(self.post(good_order(email="other@example.org"))[1]["ok"])

    def test_oversize_body(self):
        resp, data = self.post(good_order(name="x" * 20000))
        self.assertEqual(data, {"ok": False, "error": "Your order is too large."})

    def test_orders_listing(self):
        self.post(good_order())
        _, raw = self.request("GET", "/__mock/orders")
        orders = json.loads(raw)["orders"]
        self.assertEqual(orders[0]["orderId"], "SHR-0001")
        self.assertEqual(orders[0]["status"], "Unpaid")


if __name__ == "__main__":
    unittest.main()
