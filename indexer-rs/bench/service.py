"""Exercise both complete indexer processes against the same local RPC/reference recordings."""
from contextlib import contextmanager
from datetime import datetime
import argparse
import gzip
import hashlib
import json
import os
from pathlib import Path
import signal
import statistics
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit, urlunsplit, parse_qs
import uuid
from compare import HERE, RUST, compare

def target_sample_time(report):
    check, = [c for c in report['checks'] if c['name']=='verification targets']
    prefix='Finalized tips sampled at '
    assert check['ready'] and check['detail'].startswith(prefix)
    return datetime.fromisoformat(check['detail'][len(prefix):].replace('Z','+00:00')).timestamp()

def bitcoin_rpc_tx(tx):
    def vin(i):
        v={"sequence":i["sequence"],"scriptSig":{"hex":i["scriptsig"],"asm":i["scriptsig_asm"]}}
        if i.get("is_coinbase"):v["coinbase"]=""
        else:v.update(txid=i["txid"],vout=i["vout"])
        if "witness" in i:v["txinwitness"]=i["witness"]
        return v
    def vout(o):
        script={"hex":o["scriptpubkey"],"asm":o["scriptpubkey_asm"],"type":o["scriptpubkey_type"]}
        if "scriptpubkey_address" in o:script["address"]=o["scriptpubkey_address"]
        return {"value":o["value"]/1e8,"scriptPubKey":script}
    return {**{k:tx[k] for k in ["version","txid","size","weight","locktime"]},
            "vin":[vin(i) for i in tx["vin"]],"vout":[vout(o) for o in tx["vout"]]}
def digest(s): return '0x'+hashlib.sha256(str(s).encode()).hexdigest()
def rss_group(pgid):
    # Proportional set size accounts for pages shared by the Node rollout parent and worker.
    total=0
    for stat in Path('/proc').glob('[0-9]*/stat'):
        try:
            fields=stat.read_text().rsplit(')',1)[1].split()
            if int(fields[2])!=pgid: continue
            mem=(stat.parent/'smaps_rollup').read_text().splitlines()
            total+=int(next(l for l in mem if l.startswith('Pss:')).split()[1])
        except (OSError,ValueError,StopIteration):pass
    return total/1024

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("blocks",nargs='+',type=Path)
    parser.add_argument("--runs",type=int,default=3)
    parser.add_argument("--handoff",action="store_true",help="compare a Node to Rust to Node handoff against a Node control at three checkpoints")
    opts=parser.parse_args()
    base=urlsplit(os.environ["BENCH_ADMIN_URL"])
    assert base.hostname in {"localhost","127.0.0.1","::1"} and opts.runs>0
    helper=["node",str(HERE/'db.mjs')]
    indexer=HERE.parents[1]/'indexer'
    root=HERE.parents[1]
    temp='tacitbench_'+uuid.uuid4().hex[:12]
    template=temp+'_template';db=temp+'_run'
    def env(database=None):
        return {**os.environ,'DATABASE_URL':base.geturl() if database is None else urlunsplit(base._replace(path='/'+database))}
    def run(*args,database=None):
        return subprocess.check_output([*helper,*map(str,args)],env=env(database),timeout=15)
    blocks={}
    for p in opts.blocks:
        b=json.loads(gzip.decompress(p.read_bytes()))
        blocks[b['height']]={'hash':b['hash'],'body':json.dumps({'hash':b['hash'],'height':b['height'],'time':b['timestamp'],
            'previousblockhash':b['previousblockhash'],'nTx':len(b['txs']),'tx':[bitcoin_rpc_tx(t) for t in b['txs']]}).encode()}
    first=min(blocks);last=max(blocks);parent=json.loads(blocks[first]['body'])['previousblockhash'];rev='7a917a8ec4dad72210351d80bcbf269073ac790d'
    available=last
    refresh_times=[]
    cached={p.stem:gzip.decompress(p.read_bytes()) for p in opts.blocks[0].parent.glob('*.gz') if len(p.stem)==64}
    class RPC(BaseHTTPRequestHandler):
        def log_message(self,*args):pass
        def send(self,data):
            self.send_response(200);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(data)));self.end_headers()
            try:self.wfile.write(data)
            except (ConnectionError,OSError):pass
        def do_POST(self):
            try:
                req=json.loads(self.rfile.read(int(self.headers['Content-Length'])));m=req['method'];p=req['params']
                if self.path=='/bitcoin':
                    if m=='getblockcount':value=available+1
                    elif m=='getblockhash':value=parent if p[0]==first-1 else blocks[p[0]]['hash']
                    elif m=='getrawmempool':value=[]
                    elif m=='getblock':
                        raw=next(b['body'] for b in blocks.values() if b['hash']==p[0]);self.send(b'{"jsonrpc":"2.0","id":1,"result":'+raw+b'}');return
                    else:raise ValueError(m)
                else:
                    chain=int(self.path.split('/')[-1])
                    if m=='eth_chainId':value=hex(chain)
                    elif m=='eth_blockNumber':value=hex(1012)
                    elif m=='eth_getBlockByNumber':value={'hash':digest(p[0]),'number':p[0],'transactions':[]}
                    else:raise ValueError(m)
                self.send(json.dumps({'jsonrpc':'2.0','id':1,'result':value}).encode())
            except Exception as e:self.send(json.dumps({'error':{'message':str(e)}}).encode())
        def do_GET(self):
            u=urlsplit(self.path);p=u.path;q=parse_qs(u.query)
            if p.startswith('/api/tx/') and p.split('/')[-1] in cached:self.send(cached[p.split('/')[-1]]);return
            if p=='/api/blocks/tip/height':self.send(str(available+1).encode());return
            if p=='/api/mempool/txids':self.send(b'[]');return
            # Use distinct hostnames for pool/state, keeping their absolute API paths.
            pool=self.headers['Host'].startswith('localhost:')
            ident={'network':'mainnet','sourceRevision':rev,'height':first-1}
            if p=='/tacitscan/status':
                v={**ident,**({'verifierEnabled':True,'leafCount':0,'startHeight':first,'confirmations':3,'proofSystem':'test','vkHash':'fixture'} if pool else {'epoch':'fixture','hash':parent,'lastSeq':'1','start':first})}
            elif p=='/tacitscan/changes':v={**ident,'epoch':'fixture','rows':[{'seq':'1','kind':'fixture','record_key':'one','body':{'value':1},'deleted':False}]}
            elif p.startswith('/btc-pool/root/'):v={'blockHash':parent,'root':'fixture'}
            elif p=='/tacitscan/records':v={**ident,'blockHash':parent,'rows':[],'complete':True}
            elif p in ('/btc-pool/status','/btc-pool/roots'):v={**ident,'root':'fixture'}
            elif p in ('/amm/pools','/farms'):v={p.split('/')[-1]:[]}
            elif p in ('/farm/program','/farm/health'):
                if p=='/farm/health':refresh_times.append(time.time())
                v={'status':'ok'}
            else:self.send_error(404);return
            self.send(json.dumps(v).encode())
    server=ThreadingHTTPServer(('127.0.0.1',0),RPC);thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
    port=server.server_port;url='http://127.0.0.1:'+str(port)
    envrun={**env(db),**{k:'true' for k in ['PARITY_INDEXING_ENABLED','ACCEPTED_STATE_ENABLED','EVM_INDEXING_ENABLED','REFERENCE_INDEXING_ENABLED','EVM_REQUIRE_CALL_TRACES']},
        'BITCOIN_NETWORK':'mainnet','START_HEIGHT':str(first),'CONFIRMATION_DEPTH':'1','TIP_POLL_INTERVAL':'1',
        'BITCOIN_RPC_URL':url+'/bitcoin','ESPLORA_URL':url+'/api','ESPLORA_FALLBACK_URL':'','ESPLORA_MIRROR_URLS':'','MAESTRO_API_KEY':'',
        'AUTO_PROTOCOL_REPLAY':'false','TACIT_REFERENCE_URL':url,'BTC_POOL_REFERENCE_URL':'http://localhost:'+str(port),
        **{'EVM_RPC_URL_'+str(c):url+'/evm/'+str(c) for c in (1,8453,4663)}}
    results={'node':[],'rust':[]};oracle=None; snapshot_oracle=None; readiness_oracle=None
    @contextmanager
    def worker(lang):
        refresh_times.clear()
        with tempfile.TemporaryFile() as log:
            cmd=['node','dist/rollout.js'] if lang=='node' else [str(RUST),'run',str(indexer/'drizzle')]
            started=time.monotonic();p=subprocess.Popen(cmd,env=envrun,cwd=indexer,stdout=log,stderr=log,start_new_session=True)
            peak=0
            try:
                while time.monotonic()-started<60 and p.poll() is None:
                    peak=max(peak,rss_group(p.pid))
                    s=json.loads(run('progress',database=db))
                    if s['height']==available and s['jobs']==0 and s['reports']:break
                    time.sleep(.15)
                else:
                    log.seek(0);raise RuntimeError(lang+' worker failed: '+log.read().decode()[-1500:])
                elapsed=time.monotonic()-started
                yield elapsed,peak
            finally:
                if p.poll() is None:os.killpg(p.pid,signal.SIGTERM)
                p.wait(10)

    run('create',template)
    try:
        subprocess.run(['node','dist/migrate.js'],env=env(template),cwd=indexer,stdout=subprocess.DEVNULL,check=True)
        run('seed-bitcoin',first-1,parent,1700000000,database=template)
        for c in [1,8453,4663]:run('seed-evm',c,1000,digest(hex(1000)),database=template)
        if opts.handoff:
            assert last-first==5, "handoff requires six consecutive Bitcoin blocks"
            checkpoints=[]
            for label,langs in [('control',('node','node','node')),('handoff',('node','rust','node'))]:
                run('create',db,template)
                try:
                    for phase,lang in enumerate(langs):
                        available=first+2*phase+1
                        envrun['AUTO_PROTOCOL_REPLAY']='false' if phase==0 else 'true'
                        with worker(lang):
                            pass
                        rows=[json.loads(line) for line in run('dump-evm',database=db).splitlines()]
                        if label=='control':checkpoints.append(rows)
                        else:compare(checkpoints[phase],rows)
                        print(f'{label} {lang} reached {available}; checked {len(rows)} tables',flush=True)
                finally:run('drop',db)
            return
        for i in range(opts.runs+1):
            for lang in (('node','rust') if i%2==0 else ('rust','node')):
                run('create',db,template)
                try:
                    with worker(lang) as (elapsed,peak):
                        rows=[json.loads(line) for line in run('dump-evm',database=db).splitlines()]
                        if oracle is None:oracle=rows
                        compare(oracle,rows)
                        snapshots=json.loads(run('snapshot-dump',database=db))
                        published, = [r['body'] for r in snapshots if r['resource']=='readiness']
                        assert refresh_times and target_sample_time(published)<=refresh_times[0]
                        required={'accepted-state','accepted-records','farm-program','farm-health','pools','farms','status','roots','state','readiness'}
                        assert required.issubset({r['resource'] for r in snapshots if r['error'] is None}),(lang,snapshots)
                        stable = [dict(row, body={k:v for k,v in row['body'].items() if k!='generation'})
                                  for row in snapshots if row['resource']!='readiness']
                        if snapshot_oracle is None: snapshot_oracle = stable
                        compare(snapshot_oracle, stable)
                        # Workers can publish the initial report at different points during catch-up.
                        # Reevaluate at the common final cursor outside the timed interval.
                        check = ['node','dist/check-readiness.js'] if lang=='node' else [str(RUST),'readiness']
                        checked_after = time.time()
                        result = subprocess.run(check,env=envrun,cwd=indexer,capture_output=True,timeout=15)
                        report = json.loads(result.stdout)
                        assert result.returncode == (0 if report['ready'] else 1)
                        assert checked_after-.001 <= target_sample_time(report) <= time.time()
                        for check_row in report['checks']:
                            if check_row['name']=='verification targets':
                                check_row['detail']='Finalized tips sampled at <verified timestamp>'
                        stable = {k:report[k] for k in ('ready','targets','checks','sourceRevision','decoderVersion')}
                        if readiness_oracle is None: readiness_oracle = stable
                        compare(readiness_oracle['checks'], stable['checks'])
                        compare([readiness_oracle], [stable])
                        if i==0:
                            run('age-farm-snapshots',database=db)
                            aged=subprocess.run(check,env=envrun,cwd=indexer,capture_output=True,timeout=15)
                            assert aged.returncode==1
                            checks={c['name']:c['ready'] for c in json.loads(aged.stdout)['checks']}
                            assert checks['farm-health'] and not checks['farm-program']
                        if i:results[lang].append({'wall_s':elapsed,'peak_sampled_pss_mib':peak})
                finally:run('drop',db)
        print(json.dumps({'samples':results,'medians':{l:{k:statistics.median(s[k] for s in a) for k in a[0]} for l,a in results.items()}},indent=2))
    finally:
        run('drop',template);server.shutdown();server.server_close();thread.join()
if __name__=='__main__':main()
