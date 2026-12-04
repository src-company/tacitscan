"""Verify native event decoding against a viem-encoded vector for every pinned ABI event."""
import json
import os
from compare import HERE, RUST, run, compare
env={**os.environ,"DATABASE_URL":"postgresql://unused@127.0.0.1:1/unused"}
node=["node",str(HERE/"events.mjs")]
fixtures,_=run([*node,"fixtures"],env)
inputs=b"".join((json.dumps(x)+"\n").encode() for x in fixtures)
baseline,_=run(node,env,inputs)
native,_=run([str(RUST),"event"],env,inputs)
for case, result in zip(fixtures,baseline):
    assert result["eventName"]==case["name"],case
compare(baseline,native)
print(f"{len(native)} event vectors matched across {len({f['contract'] for f in fixtures})} contract ABIs")
