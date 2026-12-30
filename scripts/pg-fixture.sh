#!/bin/bash
# Own a disposable cluster, never attach to the user's PostgreSQL instance.
set -euo pipefail
base="$(cd "$(dirname "$0")/.." && pwd)/.cache/pg-fixture"
port="${PGPORT:-56413}"
[[ "$port" =~ ^[0-9]{4,5}$ ]] || exit 1
if [[ ${1:-start} == stop ]]; then
  test -f "$base/owned" && pg_ctl -D "$base/data" stop -m fast -w
  exit
fi
umask 077
mkdir -p "$base"
if [[ ! -e "$base/owned" ]]; then
  initdb -D "$base/data" -U fixture_admin -E UTF8 --no-locale --auth=trust >/dev/null
  # Only the restricted fixture role can connect via TCP. No Unix socket outside our private directory.
  printf 'local all fixture_admin trust\nhost all workbench 127.0.0.1/32 trust\n' > "$base/data/pg_hba.conf"
  touch "$base/owned"
fi
pg_ctl -D "$base/data" -l "$base/log" -o "-p $port -h 127.0.0.1 -k '$base'" -w start
export PGHOST="$base" PGPORT="$port" PGUSER=fixture_admin
if [[ ! -e "$base/seeded" ]]; then
psql -X -v ON_ERROR_STOP=1 -d postgres <<'SQL'
CREATE ROLE workbench LOGIN;
CREATE DATABASE workbench_bench;
\connect workbench_bench
CREATE TABLE public.bench_orders (id int PRIMARY KEY, label text, amount numeric(14,2), created_at date, note text);
INSERT INTO public.bench_orders SELECT n, '订单 '||n, n * 1.25, date '2026-01-01'+(n % 365), null FROM generate_series(1,10000) n;
CREATE VIEW public.bench_recent AS SELECT * FROM public.bench_orders WHERE id > 9990;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO workbench;
ANALYZE;
SQL
touch "$base/seeded"
fi
psql -X -v ON_ERROR_STOP=1 -d workbench_bench <<'SQL'
ALTER ROLE workbench RESET default_transaction_read_only;
GRANT CREATE ON SCHEMA public TO workbench;
CREATE SCHEMA IF NOT EXISTS bench_scope;
CREATE SCHEMA IF NOT EXISTS bench_other;
CREATE OR REPLACE VIEW bench_scope.scoped_items AS SELECT 42 AS id;
CREATE OR REPLACE VIEW bench_scope.ambiguous_items AS SELECT 1 AS id;
CREATE OR REPLACE VIEW bench_other.ambiguous_items AS SELECT 2 AS id;
GRANT USAGE ON SCHEMA bench_scope, bench_other TO workbench;
GRANT SELECT ON ALL TABLES IN SCHEMA bench_scope, bench_other TO workbench;
SQL
psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U workbench -d workbench_bench -c 'SELECT count(*) FROM bench_orders'
