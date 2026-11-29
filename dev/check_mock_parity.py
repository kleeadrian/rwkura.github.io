#!/usr/bin/env python3
"""Check that the mock endpoint validates orders exactly like apps-script/Code.gs.

Runs the same order bodies through validateOrder in Code.gs (with Node.js) and
through validate_order in the mock, and compares ok/total/error for each.
Run from the repo root: python3 dev/check_mock_parity.py
Exits 0 when they agree, 1 on any mismatch, 2 when Node or Code.gs is missing.
"""

import json
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import mock_merch_endpoint as mock  # noqa: E402

CODE_GS = HERE.parent / "apps-script" / "Code.gs"
TODAY = "2026-11-29"  # any day inside the placeholder round

NODE_RUNNER = r"""
const fs = require("fs"), vm = require("vm");
const ctx = { console }; vm.createContext(ctx);
vm.runInContext(fs.readFileSync(process.argv[1], "utf8"), ctx);
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const products = ctx.parseProducts(input.products);
const out = input.cases.map((c) => {
  const r = ctx.validateOrder(c, products, input.config, input.today);
  return r.ok ? { ok: true, total: r.order.total } : { ok: false, error: r.error };
});
process.stdout.write(JSON.stringify(out));
"""


def cases():
    base = {"name": "Test Runner", "email": "runner@example.org", "phone": "0400 000 000",
            "payMethod": "transfer", "items": [{"sku": "singlet", "size": "M", "qty": 2}], "website": ""}

    def v(**kw):
        d = json.loads(json.dumps(base))
        d.update(kw)
        return d

    def items(*rows):
        return [dict(zip(("sku", "size", "qty"), r)) for r in rows]

    return [
        v(), v(website="x"), v(name=""), v(name="x" * 101), v(name="a\u0001b"),
        v(email="bad"), v(email="a@b.c"), v(email="a@b.co"),
        v(phone="1234567"), v(phone="12345678"), v(phone="1" * 16), v(phone="0400-000-000x"),
        v(phone="+61 (2) 9000.0000"), v(payMethod="cash"), v(payMethod=None), v(payMethod="in_person"),
        v(items=[]), v(items="x"), v(items=[1]),
        v(items=items(("mug", "M", 1))), v(items=items(("hat", "M", 1))), v(items=items(("singlet", "m", 1))),
        v(items=items((" hat ", " One size ", 1))),
        v(items=items(("shirt", "S", 0))), v(items=items(("shirt", "S", 11))), v(items=items(("shirt", "S", 1.5))),
        v(items=items(("shirt", "S", "2"))), v(items=items(("shirt", "S", True))),
        v(items=items(("shirt", "S", None))), v(items=items(("shirt", "S", "1000"))),
        v(items=items(("shirt", "S", 4), ("shirt", "S", 6), ("socks", "One size", 3))),
        v(items=items(("shirt", "S", 6), ("shirt", "S", 5))),
        v(items=items(*[("hat", "One size", 1)] * 20)), v(items=items(*[("hat", "One size", 1)] * 21)),
        v(items=items(("shirt", "XS", 10), ("singlet", "XXL", 10), ("hat", "One size", 10), ("socks", "One size", 10))),
        [], "str", None,
    ]


def main():
    node = shutil.which("node")
    if not node or not CODE_GS.is_file():
        print(f"skipped: needs node and {CODE_GS}", file=sys.stderr)
        return 2
    all_cases = cases()
    products = [[sku, p["title"], p["price"], ",".join(p["sizes"]), True] for sku, p in mock.BUILTIN_PRODUCTS.items()]
    payload = {"cases": all_cases, "products": products, "today": TODAY,
               "config": {"round": mock.DEFAULT_ROUND, "open": True, "closes": mock.DEFAULT_CLOSES.isoformat()}}
    proc = subprocess.run([node, "-e", NODE_RUNNER, str(CODE_GS)], input=json.dumps(payload),
                          capture_output=True, text=True, check=True)
    backend = json.loads(proc.stdout)

    mismatches = 0
    for body, expected in zip(all_cases, backend):
        try:
            _, total = mock.validate_order(body, mock.BUILTIN_PRODUCTS)
            got = {"ok": True, "total": total}
        except mock.OrderError as exc:
            got = {"ok": False, "error": str(exc)}
        if got != expected:
            mismatches += 1
            print(f"MISMATCH {json.dumps(body)[:140]}\n  Code.gs: {expected}\n  mock:    {got}")
    print(f"{len(all_cases)} cases, {mismatches} mismatches")
    return 1 if mismatches else 0


if __name__ == "__main__":
    sys.exit(main())
