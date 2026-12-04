"""Measure both walkers on freshly cloned databases and verify every persistent row."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import statistics
import subprocess
import uuid
from urllib.parse import urlsplit, urlunsplit
from compare import HERE, RUST, compare
import tempfile
import time

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("blocks", nargs="+", type=Path)
parser.add_argument("--runs", type=int, default=5)
args = parser.parse_args()
admin = urlsplit(os.environ["BENCH_ADMIN_URL"])
if admin.hostname not in {"localhost", "127.0.0.1", "::1"} or args.runs < 1:
    parser.error("use a disposable local Postgres and at least one run")
prefix = "tacitbench_" + uuid.uuid4().hex[:12]
template, work = prefix+"_template", prefix+"_run"
def environment(db=None):
    url = admin.geturl() if db is None else urlunsplit(admin._replace(path="/"+db))
    return {**os.environ, "DATABASE_URL": url, "PARITY_INDEXING_ENABLED": "true", "BITCOIN_NETWORK": "mainnet"}
helper = ["node", str(HERE/"db.mjs")]
def admin_cmd(*args):
    subprocess.run([*helper, *args], env=environment(), check=True)
def timed(cmd):
    start = time.perf_counter()
    with tempfile.TemporaryFile() as log:
        process = subprocess.Popen(cmd, env=environment(work), stdout=log, stderr=log)
        _, status, usage = os.wait4(process.pid, 0)
        elapsed = time.perf_counter()-start
        process.returncode = os.waitstatus_to_exitcode(status)
        if process.returncode:
            log.seek(0)
            raise RuntimeError(log.read().decode())
        return {"wall_s": elapsed, "cpu_s": usage.ru_utime+usage.ru_stime,
                "peak_mib": usage.ru_maxrss/1024}

admin_cmd("create", template)
try:
    subprocess.run(["node", "dist/migrate.js"], cwd=HERE.parents[1]/"indexer",
                   env=environment(template), stdout=subprocess.DEVNULL, check=True)
    oracle = None
    metrics = {"node": [], "rust": []}
    for i in range(1 + args.runs):
        for lang in (("node","rust") if i % 2 == 0 else ("rust","node")):
            admin_cmd("create", work, template)
            try:
                cmd = helper if lang == "node" else [str(RUST)]
                sample = timed([*cmd, "replay", *args.blocks])
                dump = subprocess.check_output([*helper, "dump"], env=environment(work))
                rows = [json.loads(s) for s in dump.splitlines()]
                if oracle is None:
                    oracle = rows
                compare(oracle, rows)
                if i:
                    metrics[lang].append(sample)
            finally:
                admin_cmd("drop", work)
    print(json.dumps({"counts": {t["table"]:len(t["rows"]) for t in oracle},
        "digest":hashlib.sha256(json.dumps(oracle, sort_keys=True,separators=(",",":")).encode()).hexdigest(),
        "samples": metrics,"medians":{l:{k:statistics.median(x[k] for x in xs) for k in xs[0]}
        for l,xs in metrics.items()}}, indent=2))
finally:
    admin_cmd("drop",template)
