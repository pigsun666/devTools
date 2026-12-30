#!/usr/bin/env python3
"""Local-only fixtures. Requires Python 3, Java 17+, OpenSSL, Redis 6.2+ with TLS,
redis-cli, curl, tar and the project's npm dependencies. No global installation.

Run with start, status or stop. Every start creates empty Redis and Kafka stores.
Only the supervisor holding the current lock can terminate its own children.
Redis ACL and Kafka SASL use fixture / native-fixture-pass on loopback only.
The Redis build must support TLS. Use the CA printed by the start command.
"""
import base64
import fcntl
import hashlib
import os
from pathlib import Path
import shutil
import socket
import subprocess as sp
import sys
import tempfile
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / ".cache/native-fixtures"
KAFKA = BASE / "kafka_2.13-3.9.1"
SHA512 = ("1ea204ba73411737a275429ca976d440f007ff0957b90b19be41dc5a4bae5261"
          "7267769be9f0b5791714d0b3c4c760605bd426faea39edd90763585523fa2cfe")
HOST = "127.0.0.1"
REDIS = 56379
TLS = 56380
CLUSTER = (55380, 55381, 55382)
BROKER, SECURE, CONTROLLER = 59092, 59093, 59094
PASSWORD = "native-fixture-pass"  # Only for the disposable loopback servers.
CURRENT = BASE / "current"
SUMMARY = (f"Redis {REDIS} / TLS {TLS}, cluster {CLUSTER}, Kafka {BROKER} / SASL_SSL {SECURE}, "
           f"all on {HOST}; CA {BASE / 'ca.pem'}")


def prepare_kafka():
    archive = BASE / (KAFKA.name + ".tgz")
    if not archive.exists():
        download = BASE / "kafka.tgz.part"
        sp.run(["curl", "-fsSL", "--retry", "2", "--proto", "=https", "-o", download,
                f"https://archive.apache.org/dist/kafka/3.9.1/{archive.name}"], check=True)
        download.replace(archive)
    digest = hashlib.sha512()
    with archive.open("rb") as stream:
        for data in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(data)
    if digest.hexdigest() != SHA512:
        sys.exit(f"Unexpected SHA-512 for {archive}. Not extracting.")
    if not KAFKA.exists():
        sp.run(["tar", "-xzf", archive, "-C", BASE], check=True)


def certificates(work):
    def openssl(*args):
        sp.run(["openssl", *args], cwd=work, check=True, stderr=sp.DEVNULL)
    openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj",
            "/CN=Local fixture CA", "-keyout", "ca.key", "-out", "ca.pem",
            "-addext", "basicConstraints=critical,CA:true")
    openssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost",
            "-keyout", "server.key", "-out", "server.csr")
    (work / "extensions").write_text("subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n")
    openssl("x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key",
            "-CAcreateserial", "-days", "2", "-extfile", "extensions", "-out", "server.pem")
    (work / "store.pem").write_bytes((work / "server.key").read_bytes() + (work / "server.pem").read_bytes())
    shutil.copyfile(work / "ca.pem", BASE / "ca.pem")


def start_redis(work, launch):
    def command(port, *args):
        return sp.check_output(["redis-cli", "-h", HOST, "-p", str(port), *args], text=True, timeout=5)
    for port in (REDIS, *CLUSTER):
        db = work / str(port)
        db.mkdir()
        args = ["redis-server", "--bind", HOST, "--port", str(port), "--dir", db,
                "--save", "", "--appendonly", "no", "--daemonize", "no"]
        if port == REDIS:
            args += ["--tls-port", str(TLS), "--tls-cert-file", work / "server.pem",
                     "--tls-key-file", work / "server.key", "--tls-ca-cert-file", work / "ca.pem",
                     "--tls-auth-clients", "no"]
        else:
            args += ["--cluster-enabled", "yes", "--cluster-config-file", "nodes.conf",
                     "--cluster-node-timeout", "5000", "--cluster-announce-ip", HOST]
        launch(args, port)
        if command(port, "PING").strip() != "PONG":
            raise RuntimeError(f"Redis {port} did not answer PING")
        if command(port, "ACL", "SETUSER", "fixture", "on", ">" + PASSWORD, "~*", "+@all").strip() != "OK":
            raise RuntimeError("Could not initialize Redis fixture ACL")
    if command(TLS, "--tls", "--cacert", str(work / "ca.pem"), "PING").strip() != "PONG":
        raise RuntimeError("Redis TLS failed to connect")
    sp.run(["redis-cli", "--cluster", "create", *(f"{HOST}:{p}" for p in CLUSTER),
            "--cluster-replicas", "0", "--cluster-yes"], check=True, timeout=30)
    for _ in range(80):
        if all("cluster_state:ok" in command(p, "CLUSTER", "INFO") for p in CLUSTER):
            return
        time.sleep(0.2)
    raise RuntimeError("Redis cluster did not converge")


def start_kafka(work, launch):
    config = work / "server.properties"
    config.write_text(f"""process.roles=broker,controller
node.id=1
controller.quorum.voters=1@{HOST}:{CONTROLLER}
listeners=PLAINTEXT://{HOST}:{BROKER},SASL_SSL://{HOST}:{SECURE},CONTROLLER://{HOST}:{CONTROLLER}
advertised.listeners=PLAINTEXT://{HOST}:{BROKER},SASL_SSL://{HOST}:{SECURE}
inter.broker.listener.name=PLAINTEXT
controller.listener.names=CONTROLLER
listener.security.protocol.map=CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT,SASL_SSL:SASL_SSL
sasl.enabled.mechanisms=PLAIN,SCRAM-SHA-256,SCRAM-SHA-512
listener.name.sasl_ssl.plain.sasl.jaas.config=org.apache.kafka.common.security.plain.PlainLoginModule required user_fixture="{PASSWORD}";
listener.name.sasl_ssl.scram-sha-256.sasl.jaas.config=org.apache.kafka.common.security.scram.ScramLoginModule required;
listener.name.sasl_ssl.scram-sha-512.sasl.jaas.config=org.apache.kafka.common.security.scram.ScramLoginModule required;
ssl.keystore.type=PEM
ssl.keystore.location={work / 'store.pem'}
log.dirs={work / 'kraft'}
num.network.threads=2
num.io.threads=2
offsets.topic.num.partitions=1
offsets.topic.replication.factor=1
transaction.state.log.replication.factor=1
transaction.state.log.min.isr=1
group.initial.rebalance.delay.ms=0
message.max.bytes=5242880
auto.create.topics.enable=false
""")
    env = dict(os.environ, LOG_DIR=str(work / "log"), KAFKA_HEAP_OPTS="-Xms128M -Xmx384M")
    cluster = base64.urlsafe_b64encode(uuid.uuid4().bytes).decode().rstrip("=")
    args = [KAFKA / "bin/kafka-storage.sh", "format", "-t", cluster, "-c", config]
    for digest in ("256", "512"):
        args += ["--add-scram", f"SCRAM-SHA-{digest}=[name=fixture,password={PASSWORD}]"]
    sp.run(args, cwd=work, env=env, timeout=45, check=True)
    launch([KAFKA / "bin/kafka-server-start.sh", config], BROKER, env=env)
    sp.run(["node", "--input-type=module", "-e", """
import { Kafka, logLevel } from 'kafkajs';
import { readFileSync } from 'node:fs';
for (const mechanism of ['', 'plain', 'scram-sha-256', 'scram-sha-512']) {
  const admin = new Kafka({
    brokers: ['127.0.0.1:' + (mechanism ? process.env.SECURE : process.env.BROKER)],
    logLevel: logLevel.NOTHING,
    ...(mechanism && { ssl: { ca: readFileSync(process.env.CA) },
                       sasl: { mechanism, username: 'fixture', password: process.env.TEST_PASS } })
  }).admin();
  try { await admin.connect(); await admin.listTopics(); }
  finally { await admin.disconnect(); }
}
"""], cwd=ROOT, env=dict(env, CA=str(work / "ca.pem"), TEST_PASS=PASSWORD,
                          SECURE=str(SECURE), BROKER=str(BROKER)), check=True, timeout=45)


def supervise(work):
    children = []
    def launch(args, port, env=None):
        child = sp.Popen(args, cwd=work, env=env)
        children.append(child)
        for _ in range(450):
            if child.poll() is not None:
                raise RuntimeError(f"Server on {port} failed to start")
            try:
                with socket.create_connection((HOST, port), timeout=0.2):
                    return
            except OSError:
                time.sleep(0.1)
        raise RuntimeError(f"Server {port} startup timed out")

    with (BASE / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        CURRENT.write_text(work.name)
        try:
            for port in (REDIS, TLS, *CLUSTER, *(p + 10000 for p in CLUSTER), BROKER, SECURE, CONTROLLER):
                with socket.socket() as check:
                    check.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                    check.bind((HOST, port))  # Never attach to another service.
                    check.listen()
            certificates(work)
            start_redis(work, launch)
            start_kafka(work, launch)
            (work / "ready").touch()
            while not (work / "stop").exists():
                if any(child.poll() is not None for child in children):
                    raise RuntimeError("Fixture server exited unexpectedly")
                time.sleep(0.3)
        finally:
            for child in children:
                if child.poll() is None:
                    child.terminate()
            for child in children:
                try:
                    child.wait(timeout=15)
                except sp.TimeoutExpired:
                    child.kill()
                    child.wait()
            CURRENT.unlink(missing_ok=True)
            (work / "stopped").touch()


def main():
    os.umask(0o077)
    # Do not pass a caller's Redis password or Kafka JAAS/JMX options to fixtures.
    for key in list(os.environ):
        if key.startswith("KAFKA_") or key in ("JMX_PORT", "REDISCLI_AUTH"):
            os.environ.pop(key)
    BASE.mkdir(parents=True, exist_ok=True)
    action = sys.argv[1] if len(sys.argv) > 1 else "start"
    if action == "_serve":
        work = Path(sys.argv[2]).resolve()
        if work.parent != BASE or not work.name.startswith("run-"):
            sys.exit("Not a fixture directory")
        return supervise(work)
    if action in ("status", "stop"):
        if not CURRENT.exists():
            print("Fixtures stopped")
            return
        work = (BASE / CURRENT.read_text()).resolve()
        if work.parent != BASE or not work.name.startswith("run-"):
            sys.exit("Not a fixture directory")
        if action == "status":
            print(SUMMARY if (work / "ready").exists() else f"Starting in {work}")
            return
        (work / "stop").touch()
        for _ in range(200):
            if (work / "stopped").exists():
                # Keep the verified Kafka download for subsequent runs. Drop the
                # ephemeral service data and private keys after children have exited.
                if (work / "server.properties").is_file() and (work / "server.log").is_file():
                    shutil.rmtree(work)
                print("Fixtures stopped")
                return
            time.sleep(0.2)
        sys.exit("Stop not confirmed. Inspect " + str(work / "server.log"))
    if action != "start":
        sys.exit("Usage: native-fixtures.py [start|stop|status]")
    if CURRENT.exists():
        sys.exit("Fixtures already started. Check status first.")
    prepare_kafka()
    work = Path(tempfile.mkdtemp(prefix="run-", dir=BASE))
    with (work / "server.log").open("w") as log:
        child = sp.Popen([sys.executable, Path(__file__).resolve(), "_serve", work],
                         start_new_session=True, stdin=sp.DEVNULL, stdout=log, stderr=sp.STDOUT)
    print(f"Fixture log: {work / 'server.log'}", flush=True)
    for _ in range(800):
        if child.poll() is not None:
            sys.exit("Fixture startup failed. Inspect the log above.")
        if (work / "ready").exists():
            print(SUMMARY)
            return
        time.sleep(0.2)
    (work / "stop").touch()
    sys.exit("Startup timed out")


if __name__ == "__main__":
    main()
