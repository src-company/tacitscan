"""Check supported and malformed byte payloads against the production decoder."""
import json
import os
from pathlib import Path
from compare import NODE, RUST, compare, run

def cases():
    # Every first byte, including reserved and unknown values.
    yield b''
    for op in range(256):
        yield bytes([op])
    for op in range(0x21,0x70):
        for size in (2, 33, 65, 129, 138, 161, 201, 257, 513):
            yield bytes([op])+bytes(size-1)
    # Complete typed fields, malformed lengths and trailing garbage.
    from fixtures import G, valid_examples
    for wire in valid_examples():
        yield wire
        yield wire[:-1]
        yield wire+b'\xff'
        if G in wire:
            for point in (bytes(33), b'\x02' + bytes(32), b'\x02' + b'\xff'*32, b'\x02' + (5).to_bytes(32,'big')):
                yield wire.replace(G, point, 1)

if __name__ == "__main__":
    inputs=list(cases())
    payload=''.join(c.hex()+'\n' for c in inputs).encode()
    env={**os.environ,'DATABASE_URL':'postgresql://unused@127.0.0.1:1/unused'}
    base,_=run([*NODE,'decode'],env,payload)
    rust,_=run([str(RUST),'decode'],env,payload)
    errors=[(i,inputs[i][:2].hex(),len(inputs[i]),a,b) for i,(a,b) in enumerate(zip(base,rust)) if a!=b]
    if errors:
        for i,tag,n,a,b in errors[:20]:
            print(i,tag,n,str(a)[:190],str(b)[:190])
    compare(base,rust)
    assert len({r['opcode'] for r in base if 'opcode' in r}) == 51
    print(json.dumps({'cases':len(inputs),'valid_opcodes':sorted({r['opcode'] for r in base if 'opcode' in r})},indent=2))
