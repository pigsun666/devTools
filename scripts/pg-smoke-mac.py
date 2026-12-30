"""Exercise the real Tauri webview with a private fixture and ephemeral data."""
import csv
import json
import os
import runpy
import sys
import tempfile
from pathlib import Path

root = Path(__file__).resolve().parents[1]
bench = runpy.run_path(str(root / "scripts/bench-mac.py"))
program = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else root / "src-tauri/target/release/devtools-pg-prototype"
fixture = root / ".cache/pg-fixture"
if not (fixture / "owned").is_file() or not (fixture / "data/postmaster.pid").is_file():
    sys.exit("Start scripts/pg-fixture.sh first")
port = (fixture / "data/postmaster.pid").read_text().splitlines()[3]
scenario = os.environ.get("DEVTOOLS_SMOKE", "pg-smoke")
if scenario == "services-smoke":
    base = root / ".cache/native-fixtures"
    if not (base / "current").is_file() or not (base / (base / "current").read_text() / "ready").is_file():
        sys.exit("Start scripts/native-fixtures.py first")
with tempfile.TemporaryDirectory(prefix="pg-workspace-") as folder:
    marker = Path(folder) / "ready.json"
    env = dict(os.environ, PGPORT=port, DEVTOOLS_BENCH_DIR=folder, DEVTOOLS_BENCH_FILE=str(marker),
               DEVTOOLS_BENCH_SCENARIO=scenario)
    pid, started = bench["spawn"](program, env)
    try:
        bench["wait_ready"](pid, marker, started, 50)
        payload = json.loads(marker.read_text())
        if scenario == "services-smoke":
            if not payload.get("redis") or not payload.get("kafka"):
                sys.exit("Missing Redis / Kafka smoke results")
            with (Path(folder) / "messages.csv").open(encoding="utf-8-sig", newline="") as stream:
                header, row = list(csv.reader(stream))
            assert header[:3] == ["Topic", "Partition", "Offset"]
            assert row[:3] == [payload["topic"], "1", "0"] and row[5].startswith("Kafka smoke ")
            payload["csv"] = True
        elif not payload.get("cancel"):
            sys.exit("Missing pg-smoke result")
        print(json.dumps(payload, ensure_ascii=False))
    finally:
        bench["stop_child"](pid)
