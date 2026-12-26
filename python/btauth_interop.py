"""btauth/1 interop helper for test/btauth.test.ts, using the official Python SDK.
  sign <receiver_ss58> <target> <body>            -> prints headers JSON signed by //Alice
  verify <self_ss58> <target> <headers_json> <body> -> prints the verified caller, or exits 1
"""
import json, sys
import bittensor as bt
from bittensor.keyfiles import Keypair

mode = sys.argv[1]
if mode == "sign":
    receiver, target, body = sys.argv[2:5]
    h = bt.http_auth.sign(Keypair.create_from_uri("//Alice"), method="POST", path=target, body=body.encode(), receiver_ss58=receiver)
    print(json.dumps(dict(h)))
elif mode == "verify":
    me, target, headers, body = sys.argv[2:6]
    try:
        c = bt.http_auth.verify(json.loads(headers), body.encode(), method="POST", path=target, self_hotkey_ss58=me, expected_crypto_type=bt.CRYPTO_SR25519)
        print(c.hotkey_ss58)
    except bt.http_auth.AuthError as e:
        print(type(e).__name__, e, file=sys.stderr)
        sys.exit(1)
