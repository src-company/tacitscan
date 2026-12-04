"""Run matched cold-process fixtures sequentially, comparing every decoded field."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import statistics
import subprocess
import tempfile
import time

HERE = Path(__file__).resolve().parent
RUST = HERE.parent / "target/release/tacitscan-indexer"
NODE = ["node", str(HERE / "baseline.mjs")]

def run(cmd, env, input_bytes=None):
    with tempfile.TemporaryFile() as source, tempfile.TemporaryFile() as output:
        if input_bytes is not None:
            source.write(input_bytes)
            source.seek(0)
        start = time.perf_counter()
        process = subprocess.Popen(cmd, stdin=source, stdout=output, env=env)
        _, status, usage = os.wait4(process.pid, 0)
        process.returncode = os.waitstatus_to_exitcode(status)
        if process.returncode:
            raise subprocess.CalledProcessError(process.returncode, cmd)
        duration = time.perf_counter() - start
        output.seek(0)
        return [json.loads(row) for row in output], {
            "wall_s": duration, "cpu_s": usage.ru_utime + usage.ru_stime,
            "peak_mib": usage.ru_maxrss / 1024}

def compare(expected, actual):
    if len(expected) != len(actual):
        raise AssertionError(f"record count {len(expected)} vs {len(actual)}")
    for i, (a, b) in enumerate(zip(expected, actual)):
        if a != b:
            if isinstance(a, dict) and 'rows' in a and b.get('table') == a.get('table'):
                try:
                    compare(a['rows'],b['rows'])
                except AssertionError as error:
                    raise AssertionError(f"{a['table']}: {error}") from None
            if isinstance(a,dict) and isinstance(b,dict):
                delta = {key:(a.get(key),b.get(key)) for key in set(a)|set(b) if a.get(key)!=b.get(key)}
                raise AssertionError(f"record {i}: {a.get('txid', a.get('resource',''))} {str(delta)[:2600]}")
            raise AssertionError(f"record {i} differs: {str(a)[-1200:]} vs {str(b)[-1200:]}")

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("blocks", nargs="+", type=Path)
    parser.add_argument("--runs", type=int, default=5)
    args = parser.parse_args()
    if args.runs < 1:
        parser.error("--runs must be positive")
    env = {**os.environ, "DATABASE_URL": "postgresql://unused@127.0.0.1:1/unused"}
    results = {"node": [], "rust": []}
    commands = {"node": NODE, "rust": [str(RUST)]}
    oracle = None
    for i in range(1 + args.runs):
        for name in (("node", "rust") if i % 2 == 0 else ("rust", "node")):
            rows, sample = run([*commands[name], "inspect", *args.blocks], env)
            if oracle is None:
                oracle = rows
            compare(oracle, rows)
            if i:
                results[name].append(sample)
    digest = hashlib.sha256(json.dumps(oracle, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    print(json.dumps({"records": len(oracle), "digest": digest, "samples": results,
          "medians": {lang: {key: statistics.median(s[key] for s in samples)
                             for key in samples[0]} for lang, samples in results.items()}}, indent=2))
