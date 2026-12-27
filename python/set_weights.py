"""Set weights through the official Python SDK. Used by the Flux validator only when the subnet
has commit-reveal ON: the SDK builds the timelock-encrypted commit that the chain auto-reveals.

Usage: python -I set_weights.py <ws_url> <netuid> '{"2": 1.0, "3": 0.0}'
The validator hotkey secret comes from the FLUX_VALIDATOR_URI env var, never from argv.
"""
import asyncio, json, os, sys
import bittensor as bt
from bittensor.keyfiles import Keypair


async def main(ws: str, netuid: int, weights: dict) -> None:
    hotkey = Keypair.create_from_uri(os.environ["FLUX_VALIDATOR_URI"])
    async with bt.Client(network=ws) as client:
        res = await client.execute(bt.SetWeights(netuid=netuid, weights={int(k): float(v) for k, v in weights.items()}), hotkey)
        print(f"success={res.success} block_hash={res.block_hash} extrinsic_id={res.extrinsic_id}")
        if not res.success:
            sys.exit(1)


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1], int(sys.argv[2]), json.loads(sys.argv[3])))
