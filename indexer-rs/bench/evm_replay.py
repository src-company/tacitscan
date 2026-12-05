"""Compare persisted events, call traces, settlements and cursors on all three deployments."""
import argparse
import statistics
import time
import tempfile
import hashlib
import json
import os
from pathlib import Path
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlsplit, urlunsplit
import uuid
from compare import HERE, RUST, compare

parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--runs',type=int,default=1)
args=parser.parse_args()
assert args.runs>0
base=urlsplit(os.environ['BENCH_ADMIN_URL'])
assert base.hostname in ('127.0.0.1','localhost','::1')
helper=['node',str(HERE/'db.mjs')]
def env(db=None):
    return {**os.environ,'DATABASE_URL':base.geturl() if db is None else urlunsplit(base._replace(path='/'+db)),
            'EVM_REQUIRE_CALL_TRACES':'true'}
def command(args,env,cwd=None):
    return subprocess.check_output(args,env=env,cwd=cwd,timeout=90)
prefix='tacitbench_'+uuid.uuid4().hex[:12]
fixtures=[json.loads(x) for x in command(['node',str(HERE/'events.mjs'),'fixtures'],env()).splitlines()]
calls=json.loads(command(['node',str(HERE/'events.mjs'),'calls'],env()))
measurements={}
contracts=json.loads((HERE.parents[1]/'indexer/src/vendor/deployments.json').read_text())['contracts']
def h(s): return '0x'+hashlib.sha256(str(s).encode()).hexdigest()
def word(n): return n.to_bytes(32,'big').hex()
# settle(bytes publicValues, bytes proof, bytes[] memos) with an unsupported inner version.
calldata='0x717fd7f2'+word(96)+word(160)+word(192)+word(2)+'abcd'.ljust(64,'0')+word(0)+word(0)
class Stub(BaseHTTPRequestHandler):
    def log_message(self,*args): pass
    def do_POST(self):
        msg=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        try: response={'result':self.server.answer(msg['method'],msg['params'])}
        except Exception as e: response={'error':{'message':str(e)}}
        data=json.dumps(dict(jsonrpc='2.0',id=msg['id'],**response)).encode()
        self.send_response(200);self.send_header('Content-Length',str(len(data)));self.end_headers();self.wfile.write(data)
server=HTTPServer(('127.0.0.1',0),Stub)
thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
template=prefix+'_template'
command([*helper,'create',template],env())
try:
    command(['node','dist/migrate.js'],env(template),HERE.parents[1]/'indexer')
    for chain in [1,8453,4663]:
        pinned=[c for c in contracts if c['chainId']==chain]
        end=max(c['startBlock'] for c in pinned)+2
        pool=next((c['address'] for c in pinned if c['name']=='ConfidentialPool'),pinned[0]['address'])
        txid=h('transaction'+str(chain));logs=[]
        for c in pinned:
            options=[v for v in fixtures if v['contract']==c['name']]
            if not options: continue
            for v in options:
                logs.append({**v['log'],'address':c['address'],'blockNumber':hex(end),'blockHash':h(end),'transactionHash':txid,'logIndex':hex(len(logs))})
        trace=dict(type='CALL',to=pool,input=calldata,calls=[dict(type='CALL',to=pool,input=calldata,error='reverted')])
        deployed={c['name']:c['address'] for c in pinned}
        if chain==1:
            for call in calls:
                trace['calls'].append({k:v for k,v in call.items() if k!='contract'} |
                                      {'type':'CALL','to':deployed[call['contract']]})
        forked=False
        broken_parent=False
        fork_oracle=None
        def answer(method,p):
            if method=='eth_chainId':return hex(chain)
            if method=='eth_blockNumber':return hex(end+12)
            if method=='eth_getBlockByNumber':
                n=int(p[0],16)
                return dict(number=hex(n),parentHash=h("broken") if broken_parent and n==end else h(n-1),hash=h('replacement') if forked and n==end else h(n),transactions=[txid] if n==end and not forked else [])
            if method=='eth_getLogs':return [] if forked else [l for l in logs if l['address'] in p[0]['address']]
            if method=='debug_traceBlockByNumber':return [dict(txHash=txid,result=trace)] if int(p[0],16)==end and not forked else []
            if method=='eth_getTransactionByHash':return dict(to=pool,input=calldata,blockHash=h(end))
            raise ValueError(method)
        server.answer=answer
        oracle=None
        samples={'node':[], 'rust':[]}
        trials=[(i,lang) for i in range(args.runs+1) for lang in (('node','rust') if i%2==0 else ('rust','node'))]
        for i,lang in trials:
            db=prefix+'_run'
            command([*helper,'create',db,template],env())
            try:
                settings={**env(db),'EVM_RPC_URL_'+str(chain):'http://127.0.0.1:'+str(server.server_port)}
                command([*helper,'seed-evm',str(chain),str(end-2),h(end-2),'--anchor'],settings)
                if i==0 and chain==1:
                    broken_parent=True
                    with tempfile.TemporaryFile() as log:
                        rejected=subprocess.Popen([*(helper if lang=='node' else [str(RUST)]),'evm',str(chain),str(end)],
                                                  env=settings,stdout=log,stderr=log)
                        try:
                            deadline=time.monotonic()+20
                            while True:
                                failed={r['table']:r['rows'] for r in map(json.loads,command([*helper,'dump-evm'],settings).splitlines())}
                                cursor=failed['protocol_cursors'][0]
                                if cursor.get('error')=='Block changed during trace discovery':break
                                if time.monotonic()>=deadline:
                                    log.seek(0)
                                    raise AssertionError((cursor,log.read().decode()[-500:]))
                                time.sleep(.1)
                            assert int(cursor['height'])==end-2
                            assert not failed['protocol_events'] and not failed['protocol_settlements']
                        finally:
                            if rejected.poll() is None:rejected.terminate()
                            rejected.wait(timeout=10)
                    broken_parent=False
                with tempfile.TemporaryFile() as log:
                    started=time.perf_counter()
                    process=subprocess.Popen([*(helper if lang=='node' else [str(RUST)]),'evm',str(chain),str(end)],
                                               env=settings,stdout=log,stderr=log)
                    _,status,usage=os.wait4(process.pid,0)
                    elapsed=time.perf_counter()-started
                    process.returncode=os.waitstatus_to_exitcode(status)
                    if process.returncode:
                        log.seek(0)
                        raise RuntimeError(log.read().decode()[-1000:])
                if i: samples[lang].append({'wall_s':elapsed,'cpu_s':usage.ru_utime+usage.ru_stime,'peak_mib':usage.ru_maxrss/1024})
                rows=[json.loads(l) for l in command([*helper,'dump-evm'],settings).splitlines()]
                if oracle is None: oracle=rows
                else: compare(oracle,rows)
                if i==0:
                    forked=True
                    command([*(helper if lang=='node' else [str(RUST)]),'evm',str(chain),str(end)],settings)
                    fork_rows=[json.loads(l) for l in command([*helper,'dump-evm'],settings).splitlines()]
                    mapped={r['table']:r['rows'] for r in fork_rows}
                    assert not any(mapped[t] for t in ('protocol_events','protocol_assets','protocol_settlements'))
                    assert mapped['protocol_cursors'][0]['block_hash']==h('replacement')
                    if fork_oracle is None:fork_oracle=fork_rows
                    else:compare(fork_oracle,fork_rows)
                    forked=False
            finally: command([*helper,'drop',db],env())
        totals={r['table']:len(r['rows']) for r in oracle}
        assert totals['protocol_events']==len(logs)
        assert totals['protocol_settlements']==(len(calls)+1 if chain==1 else 0)
        if chain==1:
            trace_rows=next(r['rows'] for r in oracle if r['table']=='protocol_settlements')
            assert sum(r['decode_error'] is None for r in trace_rows)==len(calls)
        measurements[chain]={'events':len(logs),'settlements':totals['protocol_settlements'],'samples':samples,
          'medians':{lang:{k:statistics.median(s[k] for s in runs) for k in runs[0]} for lang,runs in samples.items()}}
    print(json.dumps(measurements,indent=2))
finally:
    command([*helper,'drop',template],env())
    server.shutdown();server.server_close();thread.join()
