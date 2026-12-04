"""Generate consecutive Esplora-format fixture blocks with every Bitcoin opcode."""
import gzip
import hashlib
import json
import sys
from pathlib import Path
from fixtures import valid_examples, G
def digest(s): return hashlib.sha256(s.encode()).hexdigest()
def push(b):
    if len(b)<76: return bytes([len(b)])+b
    if len(b)<256: return bytes([76,len(b)])+b
    return b'\x4d'+len(b).to_bytes(2,'little')+b
def leaf(payload):
    return (b'\x20'+G[1:]+b'\xac\x00\x63'+push(b'TACIT')+b'\x51'+
            b''.join(push(payload[i:i+510]) for i in range(0,len(payload),510))+b'\x68').hex()
def block(h,txs):
    bh=digest(str(h))
    for tx in txs:
        tx['status']=dict(confirmed=True,block_hash=bh,block_height=h,block_time=1700000000+h)
    return dict(height=h, hash=bh, timestamp=1700000000+h, previousblockhash=digest(str(h-1)), tx_count=len(txs),txs=txs)
def build(directory):
    directory.mkdir(parents=True,exist_ok=True)
    parent=digest('genesis transaction')
    wires=valid_examples()
    wires += [wires[0][:-1],bytes([0xff])]
    rows=[]
    for i,w in enumerate(wires):
        txid=digest('synthetic'+str(i))
        prev=dict(scriptpubkey_type='v1_p2tr',scriptpubkey_address='fixture-input')
        vin=dict(txid=parent,vout=0,prevout=prev,is_coinbase=False,witness=['00',leaf(w),'00'])
        out=dict(scriptpubkey_type='v1_p2tr',scriptpubkey_address='fixture-output',value=100)
        tx=dict(txid=txid,version=2,vin=[vin],vout=[out.copy() for _ in range(3)],fee=25)
        rows.append(tx)
        parent=txid
    for i in range(0,len(rows),10):
        b=block(1000+i//10,rows[i:i+10])
        (directory/('btc-'+str(b['height'])+'.gz')).write_bytes(gzip.compress(json.dumps(b).encode(),mtime=0))
if __name__=='__main__': build(Path(sys.argv[1]))
