"""Run the production walkers through a throttled page, restart and fork with orphaned outputs."""
import collections
import copy
import gzip
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit, urlunsplit
import uuid

from compare import HERE, RUST, compare
from synthetic import build, digest


class Recording(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        path = self.path.removeprefix('/api/').split('/')
        if path == ['blocks', 'tip', 'height']:
            data = str(self.server.tip).encode()
        elif path == ['mempool', 'txids']:
            data = json.dumps(list(self.server.txs)).encode()
        elif path[0] == 'tx':
            data = json.dumps(self.server.txs[path[1]]).encode()
        elif path[0] == 'block-height':
            data = self.server.blocks[int(path[1])]['hash'].encode()
        elif path[0] == 'block':
            block = next(b for b in self.server.blocks.values() if b['hash'] == path[1])
            if len(path) == 2:
                data = json.dumps({k:v for k,v in block.items() if k != 'txs'} | {'id':block['hash']}).encode()
            else:
                offset = int(path[3])
                if block['height'] == 1000 and offset == 25 and self.server.throttle:
                    self.server.throttle = False
                    self.send_response(429)
                    self.send_header('Retry-After', '1')
                    self.end_headers()
                    return
                self.server.pages[(block['height'], offset)] += 1
                data = json.dumps(block['txs'][offset:offset + 25]).encode()
        else:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def main():
    base = urlsplit(os.environ['BENCH_ADMIN_URL'])
    assert base.hostname in {'localhost', '127.0.0.1', '::1'}
    db = 'tacitbench_' + uuid.uuid4().hex[:12] + '_run'
    admin = {**os.environ, 'DATABASE_URL':base.geturl()}
    helper = ['node', str(HERE / 'db.mjs')]
    server = ThreadingHTTPServer(('127.0.0.1', 0), Recording)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    local = {**admin, 'DATABASE_URL':urlunsplit(base._replace(path='/' + db)),
             'BITCOIN_RPC_URL':'none', 'BITCOIN_NETWORK':'mainnet',
             'ESPLORA_URL':'http://127.0.0.1:' + str(server.server_port) + '/api',
             'ESPLORA_FALLBACK_URL':'', 'ESPLORA_MIRROR_URLS':'', 'MAESTRO_API_KEY':'',
             'DRPC_API_KEY':'', 'PARITY_INDEXING_ENABLED':'true', 'START_HEIGHT':'1000',
             'CONFIRMATION_DEPTH':'1', 'WALKER_CONFIRMATION_DEPTH':'1', 'TIP_POLL_INTERVAL':'1'}

    def helper_call(*args, env=local):
        return subprocess.check_output([*helper, *map(str, args)], env=env, timeout=10)

    def walk(lang, stop):
        command = [*helper, 'walker'] if lang == 'node' else [str(RUST), 'walk', str(stop)]
        with tempfile.TemporaryFile() as log:
            process = subprocess.Popen(command, env=local, stdout=log, stderr=log)
            try:
                if lang == 'rust':
                    process.wait(50)
                    assert process.returncode == 0
                else:
                    deadline = time.monotonic() + 50
                    while time.monotonic() < deadline and process.poll() is None:
                        if json.loads(helper_call('progress'))['height'] == stop:
                            break
                        time.sleep(.15)
                    else:
                        log.seek(0)
                        raise RuntimeError(log.read().decode()[-2000:])
            finally:
                if process.poll() is None:
                    process.terminate()
                process.wait(5)

    try:
        with tempfile.TemporaryDirectory() as directory:
            build(Path(directory))
            original = {}
            for path in Path(directory).glob('*.gz'):
                block = json.loads(gzip.decompress(path.read_bytes()))
                original[block['height']] = block
        first = original[1000]
        for i in range(41):
            first['txs'].append({'txid':digest('filler'+str(i)), 'vin':[], 'vout':[]})
        first['tx_count'] = len(first['txs'])
        server.txs = {tx['txid']:dict(tx, status={'confirmed':False})
                      for b in original.values() for tx in b['txs'] if tx['vin']}
        oracle = None
        pool_oracle = None
        for lang in ['node', 'rust']:
            server.blocks = copy.deepcopy(original)
            server.tip = 1002
            server.pages = collections.Counter()
            server.throttle = True
            helper_call('create', db, env=admin)
            try:
                subprocess.run([str(RUST),'migrate', str(HERE.parents[1]/'indexer/drizzle')],
                               env=local, stdout=subprocess.DEVNULL, check=True)
                helper_call('seed-bitcoin', 999, digest('999'), 1700000999)
                if lang == 'rust':
                    subprocess.run([str(RUST), 'jobs', 'mempool', '--once'], env=local, check=True, timeout=30)
                else:
                    helper_call('mempool')
                pending = [json.loads(l) for l in helper_call('dump').splitlines()]
                envelopes = next(r['rows'] for r in pending if r['table']=='envelopes')
                assert len(envelopes) == len(server.txs) and all(r['chain_status']=='mempool' for r in envelopes)
                if pool_oracle is None:
                    pool_oracle = pending
                else:
                    compare(pool_oracle, pending)
                walk(lang, 1001)
                assert not server.throttle
                assert [server.pages[(1000, offset)] for offset in [0,25,50]] == [1,1,1], server.pages
                fork = server.blocks[1001]
                orphan = fork['txs'].pop()['txid']
                fork['tx_count'] -= 1
                fork['hash'] = digest('fork1001')
                for tx in fork['txs']:
                    tx['status']['block_hash'] = fork['hash']
                child = server.blocks[1002]
                child['previousblockhash'] = fork['hash']
                server.tip = 1003
                walk(lang, 1002)
                def rows():
                    return [json.loads(line) for line in helper_call('dump').splitlines()]
                after = rows()
                tables = {t['table']:t['rows'] for t in after}
                for table in ['envelopes', 'protocol_envelopes']:
                    assert any(r['txid']==orphan and r['chain_status']=='orphaned' for r in tables[table])
                for table in ['protocol_outputs', 'protocol_validation_jobs', 'commitments','tx_addresses']:
                    assert all(r['txid'] != orphan for r in tables[table])
                assert [x['last_indexed_height'] for x in tables['cursor']] == [1002]
                assert any(x['height'] == 1001 and x['block_hash'] == fork['hash'] for x in tables['blocks'])
                walk(lang, 1002)
                compare(after, rows())
                if oracle is None:
                    oracle = after
                else:
                    compare(oracle, after)
            finally:
                helper_call('drop', db, env=admin)
        print('Matched mempool ingestion, promotion and both walkers across HTTP 429, retained pages, fork rewind, orphan cleanup and restart.')
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


if __name__ == '__main__':
    main()
