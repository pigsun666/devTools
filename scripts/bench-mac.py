#!/usr/bin/env python3
"""Compare instrumented, packaged Electron and Tauri builds on a local Mac.

Both executables must emit {"stage":"ready"} to DEVTOOLS_BENCH_FILE after
the same renderer milestone. Run outside a sandbox that blocks /bin/ps.
"""
import argparse
import ctypes as c
import json
import os
import platform
import signal
import statistics
import subprocess
import tempfile
import time
from pathlib import Path

LIB = c.CDLL('/usr/lib/libSystem.B.dylib')
RESPONSIBLE = LIB.responsibility_get_pid_responsible_for_pid
MIB = 1024 * 1024


def check(status):
    if status:
        raise OSError(status, os.strerror(status))


def spawn(program, env):
    # By default every child inherits the terminal's macOS responsibility ID.
    # Give the new executable its own, so its launchd-hosted WebKit processes
    # can be distinguished from those of other applications.
    attr = c.c_void_p()
    pid = c.c_int()
    path = os.fsencode(program)
    argv = (c.c_char_p * 2)(path, None)
    envp = (c.c_char_p * (len(env) + 1))(
        *(os.fsencode(k + '=' + v) for k, v in env.items()), None)
    check(LIB.posix_spawnattr_init(c.byref(attr)))
    try:
        check(LIB.responsibility_spawnattrs_setdisclaim(c.byref(attr), 1))
        started = time.monotonic_ns()
        check(LIB.posix_spawn(c.byref(pid), path, None, c.byref(attr), argv, envp))
        return pid.value, started
    finally:
        LIB.posix_spawnattr_destroy(c.byref(attr))


def stop_child(pid):
    # Never signal an arbitrary helper or a PID selected from the process list.
    # Only our unreaped direct child is eligible for termination.
    try:
        if os.waitpid(pid, os.WNOHANG)[0]:
            return
        os.kill(pid, signal.SIGTERM)
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            if os.waitpid(pid, os.WNOHANG)[0]:
                return
            time.sleep(0.05)
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
    except ChildProcessError:
        pass  # Already reaped on startup failure.
    except ProcessLookupError:
        os.waitpid(pid, 0)


def footprint(pid):
    # <sys/resource.h>, RUSAGE_INFO_V0: uuid[16], then ten uint64_t values.
    # The eighth value after the UUID is ri_phys_footprint, in bytes.
    info = (c.c_uint64 * 12)()
    if LIB.proc_pid_rusage(pid, 0, c.byref(info)) == 0:
        return info[9]
    return None


def process_sample(root):
    if RESPONSIBLE(root) != root:
        raise RuntimeError(f'Cannot identify a dedicated responsibility ID for {root}')
    # macOS ps -x alone can omit detached/XPC processes whose parent is launchd.
    listing = subprocess.check_output(
        ['/bin/ps', '-axww', '-o', 'pid=,ppid=,rss=,comm='], text=True, errors='replace')
    rows = {}
    owned = {root}
    for line in listing.splitlines():
        fields = line.split(None, 3)
        if len(fields) != 4:
            continue
        pid, ppid, rss = map(int, fields[:3])
        owner = RESPONSIBLE(pid)
        if owner == root:
            owned.add(pid)
        rows[pid] = dict(pid=pid, ppid=ppid, responsible_pid=owner,
                         name=Path(fields[3]).name, rss_kib=rss)
    if root not in rows:
        raise RuntimeError('Application exited before memory sampling')
    while True:
        descendants = {pid for pid, p in rows.items() if p['ppid'] in owned}
        if descendants <= owned:
            break
        owned.update(descendants)
    processes = [dict(rows[pid], footprint_bytes=footprint(pid)) for pid in sorted(owned)]
    physical = [p['footprint_bytes'] for p in processes]
    return {
        'processes': processes,
        'rss_mib': sum(p['rss_kib'] for p in processes) / 1024,
        'footprint_mib': sum(physical) / MIB if None not in physical else None,
    }


def wait_ready(pid, path, started, timeout):
    while time.monotonic_ns() - started < timeout * 1e9:
        exited, status = os.waitpid(pid, os.WNOHANG)
        if exited:
            raise RuntimeError(f'Application exited before ready, status {status}')
        try:
            payload = json.loads(path.read_bytes())
        except (FileNotFoundError, json.JSONDecodeError):
            time.sleep(0.005)
            continue
        if payload.get('stage') == 'ready':
            return round((time.monotonic_ns() - started) / 1e6, 3)
        if payload.get('stage') == 'error':
            raise RuntimeError(str(payload.get('error', 'Renderer failed to initialize')))
        time.sleep(0.005)
    raise TimeoutError(f'No renderer-ready marker in {timeout} seconds')


def median(records, key):
    values = [row[key] for row in records]
    return round(statistics.median(values), 3) if None not in values else None


def run_once(kind, program, scenario, timeout):
    with tempfile.TemporaryDirectory(prefix='workbench-benchmark-') as folder:
        marker = Path(folder) / 'ready.json'
        env = dict(os.environ, DEVTOOLS_BENCH_DIR=folder, DEVTOOLS_BENCH_FILE=str(marker),
                   DEVTOOLS_BENCH_SCENARIO=scenario)
        pid, started = spawn(program, env)
        try:
            startup = wait_ready(pid, marker, started, timeout)
            ready = time.monotonic()
            samples = []
            for delay in (3, 3.5, 4):
                time.sleep(max(0, ready + delay - time.monotonic()))
                elapsed = round(time.monotonic() - ready, 3)
                samples.append(dict(after_ready_s=elapsed, **process_sample(pid)))
        finally:
            stop_child(pid)
        required = 'WebContent' if kind == 'tauri' else 'Renderer'
        for sample in samples:
            names = [p['name'] for p in sample['processes']]
            if not any(required in name for name in names):
                raise RuntimeError(f'{kind} renderer not accounted for, observed {names}. '
                                   'Aborting instead of reporting partial memory.')
        return dict(app=kind, pid=pid, startup_ms=startup, samples=samples,
                    rss_mib=median(samples, 'rss_mib'),
                    footprint_mib=median(samples, 'footprint_mib'))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ('--electron', '--tauri', '--out'):
        parser.add_argument(flag, required=True, type=Path)
    parser.add_argument('--scenario', choices=['idle', 'postgres'], default='idle')
    parser.add_argument('--rounds', type=int, default=5)
    parser.add_argument('--timeout', type=float, default=30)
    args = parser.parse_args()
    if args.rounds < 1 or args.timeout <= 0:
        parser.error('Use positive rounds and timeout')
    programs = {'electron': args.electron.resolve(), 'tauri': args.tauri.resolve()}
    for path in programs.values():
        if not path.is_file() or not os.access(path, os.X_OK):
            parser.error(f'No executable at {path}')
    if args.out.resolve() in programs.values():
        parser.error('Output must be a separate file')
    args.out.parent.mkdir(parents=True, exist_ok=True)
    runs = []
    report = dict(
        macos=platform.mac_ver()[0], arch=platform.machine(), scenario=args.scenario,
        rounds=args.rounds, programs={k: str(v) for k, v in programs.items()},
        timing='posix_spawn to renderer-ready marker, 5 ms polling, no filesystem cache flush',
        accounting='all descendants and macOS responsible PID, including XPC. '
                   'RSS may count shared pages repeatedly. Physical footprint from proc_pid_rusage.',
        runs=runs, medians={})
    for number in range(1, args.rounds + 1):
        order = list(programs) if number % 2 else list(reversed(programs))
        for name in order:
            run = run_once(name, programs[name], args.scenario, args.timeout)
            run['round'] = number
            runs.append(run)
            selected = [r for r in runs if r['app'] == name]
            report['medians'][name] = {
                key: median(selected, key) for key in ('startup_ms', 'rss_mib', 'footprint_mib')}
            args.out.write_text(json.dumps(report, indent=2, ensure_ascii=False) + '\n')
            print(f"Round {number} {name}: {run['startup_ms']} ms, "
                  f"RSS {run['rss_mib']} MiB, footprint {run['footprint_mib']} MiB", flush=True)
            time.sleep(0.5)
    print(json.dumps(report['medians'], indent=2))


if __name__ == '__main__':
    main()
