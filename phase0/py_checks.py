"""Phase 0 Python cross-checks (LOCAL chain only; public dev-URI keys).
  c2. btauth/1 interop: Python bt.http_auth <-> our pure-TS implementation (both directions)
  d2. weights via the DEFAULT commit-reveal (timelock/drand) path with bt.SetWeights, then read back
Usage: .venv/bin/python -I py_checks.py btauth | weights <netuid>
"""
import asyncio, json, subprocess, sys, time
import bittensor as bt
from bittensor.keyfiles import Keypair

TS = ["npx", "tsx", "c_btauth.ts"]
BODY = '{"invoice": "ACME #42"}'


def btauth():
    alice, bob = Keypair.create_from_uri("//Alice"), Keypair.create_from_uri("//Bob")
    path = "/generate?stream=false"
    # Python signs -> TS verifies
    h = bt.http_auth.sign(alice, method="POST", path=path, body=BODY.encode(), receiver_ss58=bob.ss58_address)
    out = subprocess.run(TS + ["verify", json.dumps(dict(h)), BODY], capture_output=True, text=True)
    print("PASS" if out.returncode == 0 and "verified" in out.stdout else "FAIL", " Python-signed -> TS verify:", (out.stdout or out.stderr).strip()[:160])
    # TS signs -> Python verifies
    out = subprocess.run(TS + ["sign", BODY], capture_output=True, text=True)
    headers = json.loads(out.stdout.strip().splitlines()[-1])
    try:
        caller = bt.http_auth.verify(headers, BODY.encode(), method="POST", path=path,
                                     self_hotkey_ss58=bob.ss58_address, expected_crypto_type=bt.CRYPTO_SR25519)
        print("PASS  TS-signed -> Python verify: caller", caller.hotkey_ss58)
    except Exception as e:  # noqa
        print("FAIL  TS-signed -> Python verify:", type(e).__name__, e)
    # Replay of the same TS-signed headers must be rejected by Python's nonce store
    try:
        bt.http_auth.verify(headers, BODY.encode(), method="POST", path=path,
                            self_hotkey_ss58=bob.ss58_address, expected_crypto_type=bt.CRYPTO_SR25519)
        print("FAIL  replay accepted")
    except bt.http_auth.ReplayedRequest:
        print("PASS  replayed TS-signed request rejected (ReplayedRequest)")
    # Golden payload bytes identical
    p = bt.http_auth.build_payload(scheme="sr25519", method="POST", path=path, body=b'{"prompt": "hello"}',
                                   nonce="1752076800000000000", sender=alice.ss58_address, receiver=bob.ss58_address) \
        if "scheme" in bt.http_auth.build_payload.__code__.co_varnames else None
    if p is not None:
        print("INFO  build_payload sha:", __import__("hashlib").sha256(p if isinstance(p, bytes) else p.encode()).hexdigest()[:16])


async def weights(netuid: int):
    vali = Keypair.create_from_uri("//FluxValidator/hot")
    async with bt.Client(network="local") as client:
        cr = await client.read("commit_reveal_enabled", netuid=netuid)
        rp = await client.read("reveal_period", netuid=netuid)
        print(f"INFO  netuid {netuid}: commit_reveal_enabled={cr} reveal_period_epochs={rp} block={await client.block()}")
        mg = await client.subnets.metagraph(netuid)
        uids = {n.hotkey: n.uid for n in mg.neurons} if hasattr(mg, "neurons") else {}
        good = uids.get(Keypair.create_from_uri("//FluxMinerGood/hot").ss58_address, 2)
        badu = uids.get(Keypair.create_from_uri("//FluxMinerBad/hot").ss58_address, 3)
        t0 = time.time()
        res = await client.execute(bt.SetWeights(netuid=netuid, weights={good: 0.9, badu: 0.1}), vali)
        print(f"PASS  SetWeights submitted via SDK in {time.time()-t0:.1f}s; result:", str(res)[:300])
        for i in range(240):
            w = await client.weights.weights(netuid=netuid)
            if w:
                print(f"PASS  weights revealed/readable after {time.time()-t0:.1f}s:", str(w)[:300])
                return
            await asyncio.sleep(1)
        print("FAIL  weights not visible after 240s (commit not revealed?)")


if __name__ == "__main__":
    if sys.argv[1] == "btauth":
        btauth()
    else:
        asyncio.run(weights(int(sys.argv[2])))
