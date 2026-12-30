"""Measure the same Redis + Kafka workflow on two instrumented, disposable apps."""
from datetime import datetime
from hashlib import sha256
from pathlib import Path
from statistics import median
import argparse
import json
import runpy
import time

root = Path(__file__).resolve().parents[1]
bench = runpy.run_path(str(root / "scripts/bench-mac.py"))
parser = argparse.ArgumentParser(description=__doc__)
for flag in ("--electron", "--tauri", "--out"):
    parser.add_argument(flag, type=Path, required=True)
args = parser.parse_args()
folder = root / ".cache/native-fixtures"
current = (folder / "current").read_text().strip()
if not current.startswith("run-") or "/" in current or not (folder / current / "ready").is_file():
    parser.error("Start scripts/native-fixtures.py and seed-services.mjs first")
if args.out.exists():
    parser.error("Choose a new output file")
programs = {"electron": args.electron.resolve(strict=True), "tauri": args.tauri.resolve(strict=True)}
asar = programs["electron"].parents[1] / "Resources/app.asar"
if b"bench-000" not in asar.read_bytes() or b"bench-000" not in programs["tauri"].read_bytes():
    parser.error("Expected instrumented copies with bench-services.js")
report = {
    "scenario": "services", "started": datetime.now().astimezone().isoformat(),
    "sha256": {key: sha256(path.read_bytes()).hexdigest() for key, path in
               {**programs, "asar": asar, "observer": root / "scripts/bench-services.js"}.items()},
    "warmups": [], "runs": [], "medians": {},
}
args.out.parent.mkdir(parents=True, exist_ok=True)
once = bench["run_once"]


def verified(pid, path, started, timeout):
    elapsed = bench["wait_ready"](pid, path, started, timeout)
    value = json.loads(path.read_text())
    if value != {"stage": "ready", "redisKeys": 100, "kafkaRows": 50}:
        raise RuntimeError(f"Unexpected benchmark result {value}")
    return elapsed


once.__globals__["wait_ready"] = verified
for i in range(5):
    order = list(programs) if i % 2 else list(reversed(programs))
    for kind in order:
        print(i or "warmup", kind, "launch", flush=True)
        row = once(kind, programs[kind], "services", 65)
        if row["footprint_mib"] is None or len(row["samples"]) != 3:
            raise RuntimeError("Incomplete memory samples")
        row.update(round=i, redis_keys=100, kafka_rows=50)
        report["runs" if i else "warmups"].append(row)
        if i:
            report["medians"][kind] = {
                metric: median(r[metric] for r in report["runs"] if r["app"] == kind)
                for metric in ("startup_ms", "footprint_mib", "rss_mib")
            }
        print(i or "warmup", kind, row["startup_ms"], "ms", row["footprint_mib"], "MiB", flush=True)
        temp = args.out.with_suffix(".tmp")
        temp.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        temp.replace(args.out)
        time.sleep(0.65)
print(report["medians"])
