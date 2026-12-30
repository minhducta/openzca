#!/usr/bin/env bash
# Both containers with the limits of compose.yml, on internal networks with a stub: nothing can reach the
# Internet. Removes everything it created, the image included.
#   TEST_PROJECT  compose project, prefix of every name (default trial-test)
#   TRIAL_LABEL   value of the `project` label          (default trial-test)
#   TEST_PORT     free port on 127.0.0.1                (default 18086)
#   TEST_SUBNET   see tests/container/compose.test.yml
#   KEEP_IMAGE=1  keep the image
set -euo pipefail
cd "$(dirname "$0")/.."

project="${TEST_PROJECT:-trial-test}"
export TRIAL_LABEL="${TRIAL_LABEL:-trial-test}"
export TRIAL_IMAGE="${project}:test"
export TRIAL_PUBLISH="127.0.0.1:${TEST_PORT:-18086}"
export TEST_SUBNET="${TEST_SUBNET:-11.255.254.0/29}"
export PUBLIC_ORIGIN="https://trial.example"
export HUB_CHANNEL_NAMES='["MARKER Hub"]'
export CLIENT_IP_HEADER="x-real-ip"
# Not under /tmp: the Docker daemon may not see this shell's /tmp.
work="$PWD/.tmp/container-test"
export TEST_CERTS="$work/certs" TEST_DIR="$PWD/tests"
compose=(docker compose -p "$project" -f compose.yml -f tests/container/compose.test.yml)

passed=0
ok() { passed=$((passed + 1)); echo "ok   $1"; }
fail() { echo "FAIL $1"; "${compose[@]}" logs --no-color --tail 30 || true; exit 1; }
expect() { [ "$2" = "$3" ] && ok "$1" || fail "$1: expected '$3', got '$2'"; }
cleanup() {
  "${compose[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  [ -n "${KEEP_IMAGE:-}" ] || docker image rm "$TRIAL_IMAGE" >/dev/null 2>&1 || true
  docker images -q -f dangling=true -f label=trial-history-sync=stage | sort -u | xargs -r docker image rm >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

rm -rf "$work"; mkdir -p "$TEST_CERTS"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj "/CN=trial test CA" \
  -keyout "$work/ca.key" -out "$TEST_CERTS/ca.crt" 2>/dev/null
openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj "/CN=stub" \
  -keyout "$TEST_CERTS/stub.key" -out "$work/stub.csr" 2>/dev/null
printf 'subjectAltName=DNS:id.zalo.me,DNS:chat.zalo.me,DNS:jr.chat.zalo.me,DNS:jr.zaloapp.com\n' >"$work/san"
openssl x509 -req -in "$work/stub.csr" -CA "$TEST_CERTS/ca.crt" -CAkey "$work/ca.key" -CAcreateserial -days 1 \
  -extfile "$work/san" -out "$TEST_CERTS/stub.crt" 2>/dev/null
chmod 644 "$TEST_CERTS"/*

docker build -q -t "$TRIAL_IMAGE" --label "project=$TRIAL_LABEL" . >/dev/null
"${compose[@]}" up -d 2>/dev/null
id() { "${compose[@]}" ps -a -q "$1"; }
harness="$(id harness)" gate="$(id gate)" stub="$(id stub)"
inspect() { docker inspect -f "$2" "$1"; }
wait_log() { for _ in $(seq 100); do docker logs "$1" 2>&1 | grep -m1 "$2" && return; sleep 0.3; done; fail "no '$2' in the log"; }

for c in "$harness" "$gate"; do
  n="$(inspect "$c" '{{index .Config.Labels "com.docker.compose.service"}}')"
  h='{{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}} {{.HostConfig.SecurityOpt}} {{.HostConfig.RestartPolicy.Name}} {{.Config.User}} {{.Config.StopTimeout}} {{(index .HostConfig.Ulimits 0).Name}}={{(index .HostConfig.Ulimits 0).Hard}} {{index .HostConfig.LogConfig.Config "max-size"}}'
  expect "$n: read-only, no capabilities, no new privileges, no restart, non-root, 30 s, no core, capped log" \
    "$(inspect "$c" "$h")" "true [ALL] [no-new-privileges:true] no 1000:1000 30 core=0 5m"
done
expect "harness: CPU 1, memory 2 GiB, swappiness 1" \
  "$(inspect "$harness" '{{.HostConfig.CpuQuota}}/{{.HostConfig.CpuPeriod}} {{.HostConfig.Memory}} {{.HostConfig.MemorySwappiness}}')" "100000/100000 2147483648 1"
if docker info 2>&1 | grep -q "No swap limit support"; then
  echo "note this kernel has no swap accounting: Docker drops memswap_limit, only swappiness 1 is left"
else
  expect "harness: swap limit equals memory" "$(inspect "$harness" '{{.HostConfig.MemorySwap}}')" "2147483648"
fi
expect "harness: one network" "$(inspect "$harness" '{{len .NetworkSettings.Networks}}')" "1"
for net in $(docker network ls -q --filter "label=com.docker.compose.project=$project"); do
  expect "network is internal" "$(docker network inspect -f '{{.Internal}}' "$net")" "true"
done
docker exec "$harness" sh -c 'echo x > /app/x' 2>/dev/null && fail "the file system is writable" || ok "harness: file system is read-only"
expect "harness: code generation is blocked in docker exec too" \
  "$(docker exec "$harness" node -p 'try{new Function("");"open"}catch(e){e.name}')" "EvalError"

wait_log "$stub" STUB-UP >/dev/null
stub_ip="$(inspect "$stub" '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}')"
gate_ip="$(docker exec "$harness" node -p 'require("dns").lookup("gate",(e,a)=>console.log(a));""' | tr -d '\n')"
dial='const [h,p]=process.argv.slice(1);const s=require("net").connect({host:h,port:+p});const end=(r)=>{console.log(r);process.exit()};s.on("connect",()=>end("open")).on("error",()=>end("closed"));setTimeout(()=>end("closed"),3000)'
ask='const [h,t]=process.argv.slice(1);const s=require("net").connect(3128,h,()=>s.write(`CONNECT ${t} HTTP/1.1\r\n\r\n`));s.on("data",d=>{console.log(String(d).split(" ")[1]);process.exit()}).on("error",()=>{console.log("error");process.exit()})'
expect "harness: no direct way to the stub" "$(docker exec "$harness" node -e "$dial" "$stub_ip" 443)" "closed"
expect "gate: no way to the Internet in this test" "$(docker exec "$gate" node -e "$dial" 1.1.1.1 443)" "closed"
expect "proxy: the stub's public-looking address" "$(docker exec "$harness" node -e "$ask" gate id.zalo.me:443)" "200"
expect "proxy: another port" "$(docker exec "$harness" node -e "$ask" gate id.zalo.me:80)" "403"
expect "proxy: a private address" "$(docker exec "$harness" node -e "$ask" gate "$gate_ip:443")" "403"
expect "proxy: a name with a private address" "$(docker exec "$harness" node -e "$ask" gate harness:443)" "403"
expect "proxy: closed to the outer network" "$(docker exec "$stub" node -e "$ask" gate id.zalo.me:443)" "403"

check="$(docker exec "$harness" node src/cli/check.ts)" || fail "account-free check: $check"
echo "$check" | grep -Eq '"check":"decoder","ok":true,"sha256":"[0-9a-f]{64}"' && ok "account-free check" || fail "account-free check: $check"

code="$(wait_log "$stub" CODE | cut -d' ' -f2)"
docker exec "$harness" node src/cli/pair.ts approve "$code" >/dev/null && ok "approval command" || fail "approval command"
wait_log "$stub" STOP-NOW >/dev/null
ok "K1 declined, K3 with a second scan and a confirm by mistake"
# Both at once, as `docker compose stop` and `down` do: the harness still needs the gate to log out.
"${compose[@]}" stop harness gate >/dev/null 2>&1
expect "stopped on the confirm screen: ends by itself" "$(inspect "$harness" '{{.State.ExitCode}}')" "0"
wait_log "$stub" DONE >/dev/null
expect "the late confirm was logged out" "$(docker wait "$stub")" "0"

docker logs "$harness" >"$work/harness.log" 2>&1; docker logs "$gate" >"$work/gate.log" 2>&1
grep -Eq 'MARKER|zpsid|session-|-code|-token' "$work"/*.log && fail "something private in the logs" || ok "logs hold no name, cookie or token"
expect "harness: every line is JSON" "$(grep -vc '^{.*}$' "$work/harness.log" || true)" "0"
expect "scans printed" "$(grep -c '"event":"scan"' "$work/harness.log")" "3"
# ---- part B: starts only when complete, and the load it was sized for ----
run_b() { docker run --rm --network none --label "project=$TRIAL_LABEL" -e TRIAL_PART=B -e EGRESS_PROXY=http://gate:3128 \
  -e PUBLIC_ORIGIN="$PUBLIC_ORIGIN" -e HUB_CHANNEL_NAMES='[]' --tmpfs /run/trial:mode=0700,uid=1000 "$@" 2>&1 || true; }
hashes="$(echo 1000000000000000001 | docker run --rm -i --network none --label "project=$TRIAL_LABEL" "$TRIAL_IMAGE" node src/cli/hash-uids.ts)"
echo "$hashes" | grep -Eq '^\{"salt":"[0-9a-f]{32}","hashes":\["[0-9a-f]{64}"\]\}$' && ok "ids to salted hashes" || fail "hash-uids: $hashes"
run_b "$TRIAL_IMAGE" | grep -q "HUB_UID_HASHES is missing" && ok "part B: no start without the hub's ids" || fail "part B started without HUB_UID_HASHES"
run_b -e HUB_UID_HASHES="$hashes" -e PART_B_LOGIN=K9 "$TRIAL_IMAGE" | grep -q "PART_B_LOGIN must be one of" && ok "part B: no start with an unknown kind" || fail "PART_B_LOGIN"
started="$(run_b -e HUB_UID_HASHES="$hashes" -e PART_B_LOGIN=K3 "$TRIAL_IMAGE" timeout -s TERM 3 node src/main.ts)"
echo "$started" | grep -q '"event":"started","part":"B"' && ok "part B: starts, and ends on SIGTERM" || fail "part B: $started"
load="$(docker run --rm --network none --label "project=$TRIAL_LABEL" --memory 2g --cpu-period 100000 --cpu-quota 100000 \
  -v "$TEST_DIR:/app/tests:ro" "$TRIAL_IMAGE" node tests/load/memory.ts)" || fail "50 000 messages: $load"
ok "50 000 messages with 2 GiB and one CPU: $load"
echo "$passed checks passed"
