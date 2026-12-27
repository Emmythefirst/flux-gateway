"""flux_verify: verify a Flux gateway's receipts and compute miner weights, for any Bittensor validator.

Drop-in for an existing Python validator loop:

    import bittensor as bt
    from flux_verify import verify_gateway

    result = await verify_gateway("https://gateway.example", netuid=2, network="finney")
    if result["trusted"] and result["weights"]:
        await client.execute(bt.SetWeights(netuid=2, weights=result["weights"]), wallet)

Nothing is taken on the gateway's word: its signing hotkey must be allowed by the CHAIN to run a service
on the subnet (the subnet owner hotkey, or a hotkey holding a validator permit with a published service),
every receipt must carry a valid gateway signature and a valid miner signature, and receipts from another
chain are rejected. Weights use the same rule as the TypeScript validator (src/core/weights.ts): mean score
per miner over verified, paid receipts, weighted by how the customer paid, max-normalised.

This package checks receipts. The extra checks the Flux validator runs before trusting a gateway (sampled
re-checks, hidden tests, miners' own call logs, coverage) need access to the miners and are not included.
"""
from __future__ import annotations

import hashlib
import json
import math
import urllib.request
from typing import Any, Iterable

from bittensor import sp_core

__all__ = [
    "canonical_json", "receipt_message", "miner_response_message", "verify_receipt",
    "tally", "weights_from_receipts", "LOCAL_PAYMENT_WEIGHTS", "STRICT_PAYMENT_WEIGHTS",
    "chain_instance_id", "verify_gateway",
]

LOCAL_PAYMENT_WEIGHTS = {"gamma": 1.0, "transfer": 1.0}
STRICT_PAYMENT_WEIGHTS = {"gamma": 1.0, "transfer": 0.0}


# ---- signed bytes: must match src/core/crypto.ts canonicalJson and src/core/receipts.ts byte for byte ----

def canonical_json(value: Any) -> str:
    """Object keys sorted recursively, no whitespace, non-ASCII kept as-is (same as the TypeScript side)."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def receipt_message(body: dict) -> bytes:
    return ("flux-receipt/1\n" + canonical_json(body)).encode("utf-8")


def miner_response_message(request_id: str, response_sha256: str, gateway_hotkey: str) -> bytes:
    return "\n".join(["flux-response/1", request_id, response_sha256, gateway_hotkey]).encode("utf-8")


def _verify(message: bytes, signature_hex: str, ss58: str) -> bool:
    try:
        return bool(sp_core.verify(message, bytes.fromhex(signature_hex.removeprefix("0x")), ss58, sp_core.CRYPTO_SR25519))
    except Exception:  # noqa: BLE001 - malformed input is simply invalid
        return False


def verify_receipt(r: dict, trusted_gateway: str, expected_chain: str | None = None) -> tuple[bool, str | None]:
    """Same rules, in the same order, as verifyReceipt in src/core/receipts.ts."""
    if r.get("v") != 1:
        return False, "unknown receipt version"
    if expected_chain is not None and r.get("chain") != expected_chain:
        return False, "receipt is from another chain"
    if r.get("gateway_hotkey") != trusted_gateway:
        return False, "signed by an untrusted gateway hotkey"
    body = {k: v for k, v in r.items() if k != "signature"}
    if not _verify(receipt_message(body), r.get("signature", ""), trusted_gateway):
        return False, "bad gateway signature"
    if r.get("status") == "ok":
        if not r.get("response_sha256") or not r.get("miner_signature"):
            return False, "ok receipt without miner signature"
        if not _verify(miner_response_message(r["request_id"], r["response_sha256"], r["gateway_hotkey"]), r["miner_signature"], r["miner_hotkey"]):
            return False, "bad miner signature"
    score = r.get("score")
    if not isinstance(score, (int, float)) or not (0 <= score <= 1):
        return False, "score out of range"
    if r.get("pass") and r.get("status") != "ok":
        return False, "pass without an answer"
    return True, None


# ---- weights: must match src/core/weights.ts ----

def tally(receipts: Iterable[dict], payment_weights: dict | None = None) -> dict[str, tuple[float, float]]:
    pw = payment_weights or LOCAL_PAYMENT_WEIGHTS
    t: dict[str, tuple[float, float]] = {}
    for r in receipts:
        if not r.get("paid"):
            continue
        w = float(pw.get(r.get("payment") or "transfer", 0))
        if w <= 0:
            continue
        s, n = t.get(r["miner_hotkey"], (0.0, 0.0))
        t[r["miner_hotkey"]] = (s + w * (r["score"] if r.get("pass") else 0), n + w)
    return t


def _round_half_up(x: float) -> int:
    return int(math.floor(x + 0.5))  # JavaScript Math.round; Python's round() rounds halves to even


def weights_from_receipts(receipts: Iterable[dict], uid_of: dict[str, int], exclude: set[str] | None = None,
                          payment_weights: dict | None = None) -> dict[int, int]:
    """Verified receipts -> {uid: u16 weight}, max-normalised so the best miner gets 65535."""
    exclude = exclude or set()
    means = {hk: s / n for hk, (s, n) in tally(receipts, payment_weights).items() if n > 0}
    by_uid = {uid_of[hk]: m for hk, m in means.items() if hk in uid_of and hk not in exclude}
    top = max([0.0, *by_uid.values()])
    if top <= 0:
        return {}
    return {uid: _round_half_up(max(0.0, m) / top * 65535) for uid, m in sorted(by_uid.items())}


# ---- chain ----

def _rpc(ws_url: str, method: str, params: list) -> Any:
    """One JSON-RPC call over HTTP to the node (works for any block; no archive node needed)."""
    url = ws_url.replace("wss://", "https://", 1).replace("ws://", "http://", 1)
    req = urllib.request.Request(url, data=json.dumps({"id": 1, "jsonrpc": "2.0", "method": method, "params": params}).encode(),
                                 headers={"content-type": "application/json"})
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read())["result"]


def chain_instance_id(ws_url: str) -> str:
    """genesis hash : block 1 hash (a restarted local chain shares its genesis hash; block 1 differs)."""
    return f"{_rpc(ws_url, 'chain_getBlockHash', [0])}:{_rpc(ws_url, 'chain_getBlockHash', [1])}"


def _endpoint(network: str) -> str:
    if network.startswith(("ws://", "wss://")):
        return network
    return {"local": "ws://127.0.0.1:9944", "test": "wss://test.finney.opentensor.ai:443", "finney": "wss://entrypoint-finney.opentensor.ai:443"}[network]


def _get(url: str) -> Any:
    with urllib.request.urlopen(url, timeout=15) as resp:
        return json.loads(resp.read())


async def verify_gateway(gateway_url: str, netuid: int, network: str = "local", payment_weights: dict | None = None) -> dict:
    """Fetch a gateway's receipts, verify them against the chain, and compute weights.

    payment_weights defaults to LOCAL_PAYMENT_WEIGHTS on the local chain and STRICT_PAYMENT_WEIGHTS elsewhere
    (transfers go to the gateway operator, so self-paid traffic is nearly free; gamma burns real value).
    """
    import bittensor as bt

    gateway_url = gateway_url.rstrip("/")
    ws = _endpoint(network)
    pw = payment_weights or (LOCAL_PAYMENT_WEIGHTS if network in ("local",) or ws.startswith("ws://127.") else STRICT_PAYMENT_WEIGHTS)
    info = _get(f"{gateway_url}/v1/info")
    hotkey = info["gateway_hotkey"]
    chain = chain_instance_id(ws)
    S = "SubtensorModule"
    async with bt.Client(network=network if not network.startswith(("ws://", "wss://")) else ws) as client:
        owner = await client.query((S, "SubnetOwnerHotkey"), [netuid])
        trust, role = False, None
        if hotkey == owner:
            trust, role = True, "owner"
        else:
            uid = await client.query((S, "Uids"), [netuid, hotkey])
            permits = await client.query((S, "ValidatorPermit"), [netuid]) or []
            service = await client.query((S, "Services"), [netuid, hotkey])
            if uid is not None and uid < len(permits) and permits[uid] and service and service.get("url"):
                trust, role = True, "validator"
        n = await client.query((S, "SubnetworkN"), [netuid])
        uid_of = {}
        for u in range(int(n)):
            uid_of[await client.query((S, "Keys"), [netuid, u])] = u

    receipts, after = [], 0
    while True:
        page = _get(f"{gateway_url}/v1/receipts?after={after}&limit=500")
        receipts += page["receipts"]
        if not page["receipts"] or page["next"] == after:
            break
        after = page["next"]

    verified, rejected = [], []
    for r in receipts:
        ok, why = verify_receipt(r, hotkey, chain) if trust else (False, "gateway hotkey not allowed to run a service on chain")
        if ok and r.get("netuid") == netuid:
            verified.append(r)
        else:
            rejected.append({"request_id": r.get("request_id"), "why": why or "wrong netuid"})
    weights = weights_from_receipts(verified, uid_of, {owner, hotkey}, pw) if trust else {}
    return {
        "gateway": gateway_url, "gateway_hotkey": hotkey, "trusted": trust, "role": role, "chain": chain,
        "payment_weights": pw, "verified": len(verified), "rejected": rejected, "weights": weights,
    }
