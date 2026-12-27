"""python -m flux_verify --gateway URL --netuid N [--network local|test|finney|ws://...] [--strict]

Prints JSON: whether the gateway is trusted on chain, how many receipts verified, which were rejected and
why, and the weights {uid: u16} ready for bt.SetWeights. Exit code 1 if the gateway is not trusted.

Also: python -m flux_verify selftest <receipts.json> <trusted_hotkey> <chain> <uid_of.json> <payment_weights.json>
(used by the TypeScript test suite to check both implementations agree byte for byte).
"""
import argparse
import asyncio
import json
import sys

from . import verify_gateway, verify_receipt, weights_from_receipts


def main() -> None:
    if len(sys.argv) > 1 and sys.argv[1] == "selftest":
        receipts = json.load(open(sys.argv[2]))
        trusted, chain = sys.argv[3], sys.argv[4]
        uid_of, pw = json.load(open(sys.argv[5])), json.load(open(sys.argv[6]))
        results = [verify_receipt(r, trusted, chain) for r in receipts]
        ok = [r for r, (good, _) in zip(receipts, results) if good]
        print(json.dumps({"verdicts": [[good, why] for good, why in results], "weights": weights_from_receipts(ok, uid_of, set(), pw)}))
        return
    p = argparse.ArgumentParser(prog="flux_verify", description="Verify a Flux gateway's receipts against the chain and compute weights.")
    p.add_argument("--gateway", required=True)
    p.add_argument("--netuid", type=int, required=True)
    p.add_argument("--network", default="local")
    p.add_argument("--strict", action="store_true", help="count only gamma-paid requests (transfers go to the operator)")
    a = p.parse_args()
    result = asyncio.run(verify_gateway(a.gateway, a.netuid, a.network, {"gamma": 1.0, "transfer": 0.0} if a.strict else None))
    print(json.dumps(result, indent=2))
    sys.exit(0 if result["trusted"] else 1)


main()
