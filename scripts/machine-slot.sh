#!/usr/bin/env bash
# Глобальный меж-ворктри семафор (пул слотов на всю машину) для тяжёлых операций:
# - pool "sim"     (по умолчанию 1 слот):  iOS Simulator + xcodebuild / flutter run
# - pool "test"    (по умолчанию 2 слота): flutter test / unit / integration
# - pool "analyze" (по умолчанию 2 слота): dart analyze / flutter analyze / линтеры
#
# Использует атомарный mkdir-лок в ~/orca-plugins/workflow-view/locks/<pool>/slot-<i>.lock
# и автоматически освобождает зависшие локи мёртвых PID или просроченные по TTL.

set -euo pipefail

LOCKS_ROOT="${ORCA_LOCKS_DIR:-$HOME/orca-plugins/workflow-view/locks}"

die() {
  echo "ERROR: $*" >&2
  exit 1
}

default_slots_for_pool() {
  case "$1" in
    sim)     echo "${ORCA_SIM_SLOTS:-1}" ;;
    test)    echo "${ORCA_TEST_SLOTS:-2}" ;;
    analyze) echo "${ORCA_ANALYZE_SLOTS:-2}" ;;
    *)       echo "1" ;;
  esac
}

default_ttl_for_pool() {
  case "$1" in
    sim)     echo "${ORCA_SIM_LOCK_TTL_SEC:-2700}" ;;     # 45 мин (долгоживущая live-сессия)
    test)    echo "${ORCA_TEST_LOCK_TTL_SEC:-1200}" ;;    # 20 мин
    analyze) echo "${ORCA_ANALYZE_LOCK_TTL_SEC:-900}" ;;  # 15 мин
    *)       echo "1200" ;;
  esac
}

now_epoch() {
  date +%s
}

# Проверяет, жив ли лок; если владелец умер (для run-локов) или истёк TTL — сносит лок.
prune_if_stale() {
  local lock_dir="$1"
  local ttl="$2"
  [ -d "$lock_dir" ] || return 0
  local meta="$lock_dir/meta.json"
  if [ ! -f "$meta" ]; then
    # Защита от гонки в момент создания: даём 5 секунд на запись meta.json.
    local mtime now
    mtime="$(stat -f %m "$lock_dir" 2>/dev/null || stat -c %Y "$lock_dir" 2>/dev/null || echo 0)"
    now="$(now_epoch)"
    if [ $((now - mtime)) -gt 5 ]; then
      rm -rf "$lock_dir" 2>/dev/null || true
    fi
    return 0
  fi

  local check_res
  check_res="$(node -e '
    const fs = require("fs");
    const [metaPath, ttlSec] = process.argv.slice(1);
    try {
      const m = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      const ageSec = Math.floor((Date.now() - (m.acquiredAtMs || 0)) / 1000);
      if (ageSec > Number(ttlSec)) {
        console.log("STALE_TTL");
        process.exit(0);
      }
      if (m.mode === "run" && Number.isInteger(m.pid) && m.pid > 0) {
        try {
          process.kill(m.pid, 0);
        } catch (e) {
          if (e && e.code !== "EPERM") {
            console.log("STALE_PID");
            process.exit(0);
          }
        }
      }
      console.log("ALIVE");
    } catch {
      console.log("STALE_CORRUPT");
    }
  ' "$meta" "$ttl")"

  if [ "$check_res" != "ALIVE" ]; then
    rm -rf "$lock_dir" 2>/dev/null || true
  fi
}

owner_of_lock() {
  local lock_dir="$1"
  local meta="$lock_dir/meta.json"
  [ -f "$meta" ] || return 0
  node -e 'try{console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).owner||"")}catch{}' "$meta"
}

write_meta() {
  local lock_dir="$1"
  local pool="$2"
  local slot="$3"
  local owner="$4"
  local mode="$5"
  local pid="$6"
  local cmd_label="$7"
  node -e '
    const fs = require("fs");
    const [target, pool, slot, owner, mode, pid, cmdLabel] = process.argv.slice(1);
    fs.writeFileSync(target, JSON.stringify({
      pool,
      slot: Number(slot),
      owner,
      mode,
      pid: Number(pid) || null,
      cmd: cmdLabel || null,
      acquiredAtMs: Date.now(),
      acquiredAt: new Date().toISOString()
    }, null, 2) + "\n");
  ' "$lock_dir/meta.json" "$pool" "$slot" "$owner" "$mode" "$pid" "$cmd_label"
}

acquire_slot_internal() {
  local pool="$1"
  local slots="$2"
  local owner="$3"
  local mode="$4"
  local pid="$5"
  local wait_sec="$6"
  local cmd_label="$7"

  local pool_dir="$LOCKS_ROOT/$pool"
  local ttl
  ttl="$(default_ttl_for_pool "$pool")"
  mkdir -p "$pool_dir"

  local start_ts elapsed notified="false"
  start_ts="$(now_epoch)"

  while true; do
    # 1. Реентрантность для manual-локов того же owner (worktree).
    if [ "$mode" = "lease" ] && [ -n "$owner" ]; then
      local i
      for ((i = 1; i <= slots; i++)); do
        local ld="$pool_dir/slot-$i.lock"
        prune_if_stale "$ld" "$ttl"
        if [ -d "$ld" ] && [ "$(owner_of_lock "$ld")" = "$owner" ]; then
          write_meta "$ld" "$pool" "$i" "$owner" "$mode" "$pid" "$cmd_label"
          echo "$ld"
          return 0
        fi
      done
    fi

    # 2. Пробуем атомарно занять любой свободный слот.
    local i
    for ((i = 1; i <= slots; i++)); do
      local ld="$pool_dir/slot-$i.lock"
      prune_if_stale "$ld" "$ttl"
      if mkdir "$ld" 2>/dev/null; then
        write_meta "$ld" "$pool" "$i" "$owner" "$mode" "$pid" "$cmd_label"
        echo "$ld"
        return 0
      fi
    done

    elapsed=$(( $(now_epoch) - start_ts ))
    if [ "$elapsed" -ge "$wait_sec" ]; then
      die "Таймаут ожидания слота в пуле '$pool' ($wait_sec сек). Проверь: machine-slot.sh status"
    fi

    if [ "$notified" = "false" ]; then
      echo "[machine-slot] пул '$pool' ($slots сл.) занят, ждём освобождения слота (owner=$owner)..." >&2
      notified="true"
    fi
    sleep 2
  done
}

cmd_acquire() {
  local pool="sim" slots="" owner="" wait_sec="1800"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --pool) pool="$2"; shift 2 ;;
      --slots) slots="$2"; shift 2 ;;
      --owner) owner="$2"; shift 2 ;;
      --wait-sec) wait_sec="$2"; shift 2 ;;
      *) die "Неизвестный аргумент: $1" ;;
    esac
  done
  [ -n "$slots" ] || slots="$(default_slots_for_pool "$pool")"
  [ -n "$owner" ] || owner="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
  local ld
  ld="$(acquire_slot_internal "$pool" "$slots" "$owner" "lease" "$$" "$wait_sec" "lease")"
  node -e 'console.log(JSON.stringify({ ok: true, pool: process.argv[1], owner: process.argv[2], lockDir: process.argv[3] }, null, 2))' "$pool" "$owner" "$ld"
}

cmd_release() {
  local pool="sim" owner="" all="false"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --pool) pool="$2"; shift 2 ;;
      --owner) owner="$2"; shift 2 ;;
      --all) all="true"; shift ;;
      *) die "Неизвестный аргумент: $1" ;;
    esac
  done
  local pool_dir="$LOCKS_ROOT/$pool"
  [ -d "$pool_dir" ] || { echo '{"ok":true,"released":0}'; return 0; }
  [ -n "$owner" ] || owner="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
  local count=0 ld
  for ld in "$pool_dir"/slot-*.lock; do
    [ -d "$ld" ] || continue
    if [ "$all" = "true" ] || [ "$(owner_of_lock "$ld")" = "$owner" ]; then
      rm -rf "$ld"
      count=$((count + 1))
    fi
  done
  node -e 'console.log(JSON.stringify({ ok: true, pool: process.argv[1], released: Number(process.argv[2]) }, null, 2))' "$pool" "$count"
}

cmd_run() {
  local pool="test" slots="" owner="" wait_sec="1800"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --pool) pool="$2"; shift 2 ;;
      --slots) slots="$2"; shift 2 ;;
      --owner) owner="$2"; shift 2 ;;
      --wait-sec) wait_sec="$2"; shift 2 ;;
      --) shift; break ;;
      *) break ;;
    esac
  done
  [ "$#" -gt 0 ] || die "Укажи команду после -- (например: machine-slot.sh run --pool test -- flutter test --concurrency=2)"
  [ -n "$slots" ] || slots="$(default_slots_for_pool "$pool")"
  [ -n "$owner" ] || owner="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"

  local ld
  ld="$(acquire_slot_internal "$pool" "$slots" "$owner" "run" "$$" "$wait_sec" "$*")"
  trap 'rm -rf "$ld" 2>/dev/null || true' EXIT INT TERM
  "$@"
  local rc=$?
  rm -rf "$ld" 2>/dev/null || true
  trap - EXIT INT TERM
  return "$rc"
}

cmd_status() {
  mkdir -p "$LOCKS_ROOT"
  # Сначала прочищаем протухшие локи во всех пулах.
  local pool_dir ld pool ttl
  for pool_dir in "$LOCKS_ROOT"/*; do
    [ -d "$pool_dir" ] || continue
    pool="$(basename "$pool_dir")"
    ttl="$(default_ttl_for_pool "$pool")"
    for ld in "$pool_dir"/slot-*.lock; do
      [ -d "$ld" ] || continue
      prune_if_stale "$ld" "$ttl"
    done
  done
  node -e '
    const fs = require("fs");
    const path = require("path");
    const root = process.argv[1];
    const pools = {};
    for (const pool of fs.readdirSync(root)) {
      const pdir = path.join(root, pool);
      if (!fs.statSync(pdir).isDirectory()) continue;
      const active = [];
      for (const entry of fs.readdirSync(pdir)) {
        if (!entry.endsWith(".lock")) continue;
        const metaPath = path.join(pdir, entry, "meta.json");
        try {
          active.push(JSON.parse(fs.readFileSync(metaPath, "utf8")));
        } catch {}
      }
      pools[pool] = active;
    }
    console.log(JSON.stringify({ locksRoot: root, pools }, null, 2));
  ' "$LOCKS_ROOT"
}

usage() {
  cat <<'EOF'
Использование: machine-slot.sh <команда> [опции]

Команды:
  run --pool <sim|test|analyze> [--slots N] [--wait-sec 1800] -- <cmd...>
      Ждёт свободный слот, выполняет команду и гарантированно освобождает слот по выходу.
  acquire --pool <pool> [--slots N] [--owner <path>] [--wait-sec 1800]
      Занимает долгоживущий слот (реентрантно для того же owner).
  release --pool <pool> [--owner <path> | --all]
      Освобождает слот.
  status
      Показывает текущие занятые слоты по всем пулам.
EOF
}

cmd="${1:-help}"
shift || true
case "$cmd" in
  run)            cmd_run "$@" ;;
  acquire)        cmd_acquire "$@" ;;
  release)        cmd_release "$@" ;;
  status)         cmd_status "$@" ;;
  help|-h|--help) usage ;;
  *)              die "Неизвестная команда: $cmd" ;;
esac
