#!/usr/bin/env bash
# Изолированное управление iOS-симулятором на уровне одного git worktree в Orca.
#
# Возможности для масштабирования на 10–20 параллельных worktree:
# 1. Глобальный семафор (machine-slot.sh, пул "sim", по умолчанию 1 слот на машину):
#    одновременно собирается/работает только 1 симулятор (ORCA_SIM_SLOTS=2 при желании),
#    остальные worktree спокойно ждут освобождения слота.
# 2. Персональный клон "orca-wt-<WORKTREE_NAME>" из эталона "orca-base-template"
#    (UDID в <worktree>/.orca/simulator.json). В Shutdown клон занимает 0 RAM и 0 CPU.
# 3. APFS copy-on-write кэш ios/Pods (~/orca-plugins/workflow-view/pods-cache/<sha256>) —
#    при совпадении Podfile.lock клонирует ios/Pods за <1 сек без холодного pod install.
# 4. Запись видео (record-start / record-stop) + скриншоты + finish (авто-Shutdown без
#    удаления клона + освобождение слота) + быстрый reopen уже установленного .app без rebuild.
# 5. Удаление клона ТОЛЬКО с явным флагом --yes (после подтверждения человека).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -x "$SCRIPT_DIR/machine-slot.sh" ]; then
  SLOT_SCRIPT="$SCRIPT_DIR/machine-slot.sh"
else
  SLOT_SCRIPT="$HOME/orca-plugins/workflow-view/scripts/machine-slot.sh"
fi
TEMPLATE_NAME="orca-base-template"
TEMPLATE_META="${ORCA_SIM_TEMPLATE_META:-$HOME/orca-plugins/workflow-view/sim-template.json}"
PODS_CACHE_ROOT="${ORCA_PODS_CACHE_DIR:-$HOME/orca-plugins/workflow-view/pods-cache}"

resolve_orca_bin() {
  if [ -n "${ORCA_CLI_COMMAND:-}" ] && command -v "$ORCA_CLI_COMMAND" >/dev/null 2>&1; then
    echo "$ORCA_CLI_COMMAND"
    return 0
  fi
  if command -v orca >/dev/null 2>&1; then
    command -v orca
    return 0
  fi
  if [ -x "/Applications/Orca.app/Contents/Resources/bin/orca" ]; then
    echo "/Applications/Orca.app/Contents/Resources/bin/orca"
    return 0
  fi
  if [ -x "$HOME/.local/bin/orca" ]; then
    echo "$HOME/.local/bin/orca"
    return 0
  fi
  return 1
}

resolve_default_runtime() {
  if [ -n "${ORCA_SIM_RUNTIME:-}" ]; then
    echo "$ORCA_SIM_RUNTIME"
    return 0
  fi
  xcrun simctl list runtimes available -j | node -e '
    const data = JSON.parse(require("fs").readFileSync(0, "utf8"));
    const ios = (data.runtimes || [])
      .filter((r) => r.isAvailable !== false && typeof r.identifier === "string" && /iOS/i.test(r.identifier));
    const latest = ios[ios.length - 1];
    if (latest) console.log(latest.identifier);
  '
}

resolve_default_device_type() {
  if [ -n "${ORCA_SIM_DEVICE_TYPE:-}" ]; then
    echo "$ORCA_SIM_DEVICE_TYPE"
    return 0
  fi
  xcrun simctl list devicetypes -j | node -e '
    const data = JSON.parse(require("fs").readFileSync(0, "utf8"));
    const list = (data.devicetypes || []).filter((t) => typeof t.identifier === "string");
    const pros = list.filter((t) => /iPhone.*Pro$/i.test(t.name || ""));
    const iphones = list.filter((t) => /iPhone/i.test(t.name || ""));
    const pick = pros[pros.length - 1] || iphones[iphones.length - 1];
    if (pick) console.log(pick.identifier);
  '
}

die() {
  echo "ERROR: $*" >&2
  exit 1
}

worktree_root() {
  git rev-parse --show-toplevel 2>/dev/null || pwd
}

main_repo_root() {
  local common
  common="$(git rev-parse --git-common-dir 2>/dev/null || true)"
  if [ -n "$common" ] && [ "$common" != ".git" ]; then
    (cd "$common/.." && pwd)
  else
    worktree_root
  fi
}

ensure_git_exclude() {
  local common exclude
  common="$(git rev-parse --git-common-dir 2>/dev/null || true)"
  [ -n "$common" ] || return 0
  exclude="$common/info/exclude"
  mkdir -p "$(dirname "$exclude")"
  touch "$exclude"
  for pattern in ".orca/simulator.json" ".orca/sim-app.pid" ".orca/sim-video.pid" ".orca/sim-video.path" ".orca/sim-evidence/"; do
    if ! grep -qxF "$pattern" "$exclude" 2>/dev/null; then
      printf '%s\n' "$pattern" >> "$exclude"
    fi
  done
}

# Возвращает "<udid>|<state>|<name>" для устройства по точному имени или UDID.
find_sim() {
  local query="$1"
  xcrun simctl list devices -j | node -e '
    const q = process.argv[1];
    const data = JSON.parse(require("fs").readFileSync(0, "utf8"));
    for (const list of Object.values(data.devices || {})) {
      for (const d of list) {
        if (!d.isAvailable) continue;
        if (d.udid === q || d.name === q) {
          console.log(`${d.udid}|${d.state}|${d.name}`);
          process.exit(0);
        }
      }
    }
  ' "$query"
}

resolve_template_info() {
  local saved_udid=""
  if [ -f "$TEMPLATE_META" ]; then
    saved_udid="$(node -e 'try{console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).udid||"")}catch{}' "$TEMPLATE_META")"
  fi
  if [ -n "$saved_udid" ]; then
    local info
    info="$(find_sim "$saved_udid")"
    if [ -n "$info" ]; then
      echo "$info"
      return 0
    fi
  fi
  find_sim "$TEMPLATE_NAME"
}

resolve_worktree_udid() {
  local root meta udid info
  root="$(worktree_root)"
  meta="$root/.orca/simulator.json"
  if [ -f "$meta" ]; then
    udid="$(node -e 'try{console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).udid||"")}catch{}' "$meta")"
    if [ -n "$udid" ]; then
      info="$(find_sim "$udid")"
      if [ -n "$info" ]; then
        echo "$udid"
        return 0
      fi
    fi
  fi
  return 1
}

write_json() {
  local target="$1"
  local content="$2"
  mkdir -p "$(dirname "$target")"
  printf '%s\n' "$content" > "$target"
}

acquire_sim_slot() {
  local root="$1"
  local wait_sec="${2:-1800}"
  if [ -x "$SLOT_SCRIPT" ]; then
    "$SLOT_SCRIPT" acquire --pool sim --owner "$root" --wait-sec "$wait_sec" >/dev/null
  fi
}

release_sim_slot() {
  local root="$1"
  if [ -x "$SLOT_SCRIPT" ]; then
    "$SLOT_SCRIPT" release --pool sim --owner "$root" >/dev/null 2>&1 || true
  fi
}

# APFS copy-on-write кэш ios/Pods по хешу ios/Podfile.lock (ускоряет холодный worktree в 2-4x).
seed_ios_pods_cache() {
  local root="$1"
  local main_root="$2"
  local lockfile="$root/ios/Podfile.lock"
  [ -f "$lockfile" ] || return 0
  [ ! -f "$root/ios/Pods/Manifest.lock" ] || return 0

  local sha cache_pods main_lock
  sha="$(shasum -a 256 "$lockfile" | awk '{print $1}')"
  cache_pods="$PODS_CACHE_ROOT/$sha/Pods"
  main_lock="$main_root/ios/Podfile.lock"

  if [ -d "$cache_pods" ] && [ -f "$cache_pods/Manifest.lock" ]; then
    rm -rf "$root/ios/Pods"
    cp -cR "$cache_pods" "$root/ios/Pods" 2>/dev/null || cp -R "$cache_pods" "$root/ios/Pods"
    echo "[worktree-sim] ios/Pods восстановлен из APFS CoW-кэша ($sha)" >&2
    return 0
  fi

  if [ "$main_root" != "$root" ] && [ -f "$main_lock" ] && [ -f "$main_root/ios/Pods/Manifest.lock" ]; then
    local main_sha
    main_sha="$(shasum -a 256 "$main_lock" | awk '{print $1}')"
    if [ "$main_sha" = "$sha" ]; then
      rm -rf "$root/ios/Pods"
      cp -cR "$main_root/ios/Pods" "$root/ios/Pods" 2>/dev/null || cp -R "$main_root/ios/Pods" "$root/ios/Pods"
      echo "[worktree-sim] ios/Pods клонирован из главного репо через APFS CoW ($sha)" >&2
      return 0
    fi
  fi
}

save_ios_pods_cache() {
  local root="$1"
  local lockfile="$root/ios/Podfile.lock"
  [ -f "$lockfile" ] || return 0
  [ -f "$root/ios/Pods/Manifest.lock" ] || return 0
  local sha cache_dir tmp_dir
  sha="$(shasum -a 256 "$lockfile" | awk '{print $1}')"
  cache_dir="$PODS_CACHE_ROOT/$sha"
  [ ! -f "$cache_dir/Pods/Manifest.lock" ] || return 0
  mkdir -p "$PODS_CACHE_ROOT"
  tmp_dir="$PODS_CACHE_ROOT/.tmp-${sha}-$$"
  rm -rf "$tmp_dir"
  mkdir -p "$tmp_dir"
  if cp -cR "$root/ios/Pods" "$tmp_dir/Pods" 2>/dev/null; then
    mv "$tmp_dir" "$cache_dir" 2>/dev/null || rm -rf "$tmp_dir"
  else
    rm -rf "$tmp_dir"
  fi
}

resolve_bundle_id() {
  local root="$1"
  local main_root="$2"
  node -e '
    const fs = require("fs");
    const path = require("path");
    const [root, mainRoot] = process.argv.slice(1);
    const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; } };
    const cfgPath = fs.existsSync(path.join(root, ".orca/flutter-annotator.json"))
      ? path.join(root, ".orca/flutter-annotator.json")
      : path.join(mainRoot, ".orca/flutter-annotator.json");
    const cfg = readJson(cfgPath);
    const profile = Array.isArray(cfg?.profiles) ? cfg.profiles[0] : cfg;
    const args = Array.isArray(profile?.flutterArgs) ? profile.flutterArgs : [];
    for (const arg of args) {
      const m = /^--dart-define-from-file=(.+)$/.exec(String(arg));
      if (!m) continue;
      const rel = m[1];
      const candidate = fs.existsSync(path.join(root, rel)) ? path.join(root, rel) : path.join(mainRoot, rel);
      const data = readJson(candidate);
      if (data && typeof data.BUNDLE_ID === "string" && data.BUNDLE_ID.trim()) {
        console.log(data.BUNDLE_ID.trim());
        process.exit(0);
      }
    }
    const pbxCandidates = [
      path.join(root, "ios/Runner.xcodeproj/project.pbxproj"),
      path.join(mainRoot, "ios/Runner.xcodeproj/project.pbxproj")
    ];
    for (const pbxPath of pbxCandidates) {
      if (!fs.existsSync(pbxPath)) continue;
      const raw = fs.readFileSync(pbxPath, "utf8");
      const matches = [...raw.matchAll(/PRODUCT_BUNDLE_IDENTIFIER\s*=\s*"?([^";\s]+)"?;/g)]
        .map((m) => m[1])
        .filter((id) => id && !id.includes("$(") && !/Tests?$/i.test(id));
      if (matches[0]) {
        console.log(matches[0]);
        process.exit(0);
      }
    }
  ' "$root" "$main_root"
}

attach_in_orca() {
  local udid="$1"
  local orca_bin=""
  if orca_bin="$(resolve_orca_bin)"; then
    "$orca_bin" emulator attach "$udid" --worktree current --focus --json >/dev/null 2>&1 \
      || "$orca_bin" emulator attach "$udid" --worktree active --focus --json >/dev/null 2>&1 \
      || true
  fi
}

boot_and_attach() {
  local udid="$1"
  local info state
  info="$(find_sim "$udid")"
  [ -n "$info" ] || die "Симулятор $udid не найден в CoreSimulator"
  state="${info#*|}"
  state="${state%%|*}"
  if [ "$state" != "Booted" ]; then
    xcrun simctl boot "$udid" >/dev/null 2>&1 || true
    xcrun simctl bootstatus "$udid" -b >/dev/null 2>&1 || true
  fi
  attach_in_orca "$udid"
}

stop_video_internal() {
  local root="$1"
  local vpid_file="$root/.orca/sim-video.pid"
  local vpath_file="$root/.orca/sim-video.path"
  local video_path=""
  if [ -f "$vpath_file" ]; then
    video_path="$(cat "$vpath_file" 2>/dev/null || true)"
  fi
  if [ -f "$vpid_file" ]; then
    local vpid
    vpid="$(cat "$vpid_file" 2>/dev/null || true)"
    if [ -n "$vpid" ] && kill -0 "$vpid" 2>/dev/null; then
      # SIGINT обязателен для simctl recordVideo, чтобы корректно дописался контейнер mp4.
      kill -INT "$vpid" 2>/dev/null || true
      local i=0
      while kill -0 "$vpid" 2>/dev/null && [ "$i" -lt 15 ]; do
        sleep 0.3
        i=$((i + 1))
      done
      kill -9 "$vpid" 2>/dev/null || true
    fi
    rm -f "$vpid_file" "$vpath_file"
  fi
  echo "$video_path"
}

run_flutter_on_udid() {
  local udid="$1"
  local wait_sec="${2:-180}"
  local root main_root evidence_dir log_file pid_file
  root="$(worktree_root)"
  main_root="$(main_repo_root)"
  evidence_dir="$root/.orca/sim-evidence"
  log_file="$evidence_dir/flutter.log"
  pid_file="$root/.orca/sim-app.pid"
  mkdir -p "$evidence_dir"
  ensure_git_exclude

  if [ -f "$pid_file" ]; then
    local old_pid
    old_pid="$(cat "$pid_file" 2>/dev/null || true)"
    if [ -n "$old_pid" ] && kill -0 "$old_pid" 2>/dev/null; then
      kill "$old_pid" 2>/dev/null || true
      sleep 1
    fi
    rm -f "$pid_file"
  fi

  local flutter_bin dart_bin
  if [ -x "$root/.fvm/flutter_sdk/bin/flutter" ]; then
    flutter_bin="$root/.fvm/flutter_sdk/bin/flutter"
    dart_bin="$root/.fvm/flutter_sdk/bin/dart"
  elif [ -x "$main_root/.fvm/flutter_sdk/bin/flutter" ]; then
    flutter_bin="$main_root/.fvm/flutter_sdk/bin/flutter"
    dart_bin="$main_root/.fvm/flutter_sdk/bin/dart"
  else
    flutter_bin="$(command -v flutter || true)"
    dart_bin="$(command -v dart || true)"
  fi
  [ -n "$flutter_bin" ] || die "flutter SDK не найден ни в .fvm, ни в PATH"

  seed_ios_pods_cache "$root" "$main_root"

  local cfg_path=""
  if [ -f "$root/.orca/flutter-annotator.json" ]; then
    cfg_path="$root/.orca/flutter-annotator.json"
  elif [ -f "$main_root/.orca/flutter-annotator.json" ]; then
    cfg_path="$main_root/.orca/flutter-annotator.json"
  fi

  local pre_run="" pre_run_if_missing=""
  local -a extra_args=()
  if [ -n "$cfg_path" ]; then
    eval "$(node -e '
      const fs = require("fs");
      const path = require("path");
      const [cfgPath, root, mainRoot, dartBin] = process.argv.slice(1);
      const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      const profile = Array.isArray(raw.profiles) ? raw.profiles[0] : raw;
      const resolvePlaceholders = (s) => String(s || "")
        .replace(/\{dart\}/g, dartBin)
        .replace(/\{localOrMainRepo:([^}]+)\}/g, (_, rel) => {
          const localP = path.join(root, rel);
          return fs.existsSync(localP) ? localP : path.join(mainRoot, rel);
        });
      const sh = (s) => "'"'"'" + String(s).replace(/'\''/g, "'\''\\'\'''\''") + "'"'"'";
      if (profile.preRun) console.log("pre_run=" + sh(resolvePlaceholders(profile.preRun)));
      if (profile.preRunIfMissing) console.log("pre_run_if_missing=" + sh(profile.preRunIfMissing));
      const args = Array.isArray(profile.flutterArgs) ? profile.flutterArgs.map(resolvePlaceholders) : [];
      console.log("extra_args=(" + args.map(sh).join(" ") + ")");
    ' "$cfg_path" "$root" "$main_root" "$dart_bin")"
  fi

  if [ -n "$pre_run" ]; then
    if [ -z "$pre_run_if_missing" ] || [ ! -e "$root/$pre_run_if_missing" ]; then
      (cd "$root" && bash -c "$pre_run") >&2
    fi
  fi

  : > "$log_file"
  (
    cd "$root"
    nohup "$flutter_bin" run -d "$udid" "${extra_args[@]}" </dev/null >>"$log_file" 2>&1 &
    echo $! > "$pid_file"
  )

  local app_pid
  app_pid="$(cat "$pid_file")"

  local elapsed=0 ready=0 failed=0 vm_uri=""
  while [ "$elapsed" -lt "$wait_sec" ]; do
    if ! kill -0 "$app_pid" 2>/dev/null; then
      failed=1
      break
    fi
    if grep -qE "Flutter run key commands|A Dart VM Service|Syncing files to device|An Observatory debugger" "$log_file" 2>/dev/null; then
      ready=1
      vm_uri="$(grep -oE "http://127\.0\.0\.1:[0-9]+/[^[:space:]]+" "$log_file" | tail -n 1 || true)"
      break
    fi
    if grep -qE "Error launching application|Could not build the application|Build failed|Unhandled exception" "$log_file" 2>/dev/null; then
      failed=1
      break
    fi
    sleep 2
    elapsed=$((elapsed + 2))
  done

  if [ "$ready" = "1" ]; then
    save_ios_pods_cache "$root"
  fi

  node -e '
    console.log(JSON.stringify({
      ok: process.argv[1] === "1",
      failed: process.argv[2] === "1",
      timedOut: process.argv[1] !== "1" && process.argv[2] !== "1",
      udid: process.argv[3],
      pid: Number(process.argv[4]),
      vmServiceUri: process.argv[5] || null,
      logFile: process.argv[6]
    }, null, 2));
  ' "$ready" "$failed" "$udid" "$app_pid" "$vm_uri" "$log_file"
  [ "$ready" = "1" ] || exit 1
}

cmd_template_init() {
  local device_type=""
  local runtime=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --device-type) device_type="$2"; shift 2 ;;
      --runtime) runtime="$2"; shift 2 ;;
      *) die "Неизвестный аргумент: $1" ;;
    esac
  done
  [ -n "$device_type" ] || device_type="$(resolve_default_device_type)"
  [ -n "$runtime" ] || runtime="$(resolve_default_runtime)"
  [ -n "$device_type" ] || die "Не найден доступный iPhone deviceType в CoreSimulator (установи iOS Simulator в Xcode)"
  [ -n "$runtime" ] || die "Не найден доступный iOS runtime в CoreSimulator (установи iOS Simulator runtime в Xcode)"

  local info udid created="false"
  info="$(resolve_template_info)"
  if [ -n "$info" ]; then
    udid="${info%%|*}"
  else
    udid="$(xcrun simctl create "$TEMPLATE_NAME" "$device_type" "$runtime")"
    created="true"
  fi

  write_json "$TEMPLATE_META" "$(node -e '
    console.log(JSON.stringify({
      name: process.argv[1],
      udid: process.argv[2],
      deviceType: process.argv[3],
      runtime: process.argv[4],
      updatedAt: new Date().toISOString()
    }, null, 2));
  ' "$TEMPLATE_NAME" "$udid" "$device_type" "$runtime")"

  boot_and_attach "$udid"
  node -e '
    console.log(JSON.stringify({
      ok: true,
      created: process.argv[1] === "true",
      name: process.argv[2],
      udid: process.argv[3],
      state: "Booted",
      nextStep: "Настрой эталон (логин/разрешения), затем выполни: worktree-sim.sh template-seal"
    }, null, 2));
  ' "$created" "$TEMPLATE_NAME" "$udid"
}

cmd_template_launch() {
  local info udid
  info="$(resolve_template_info)"
  [ -n "$info" ] || die "Эталон $TEMPLATE_NAME не создан. Сначала запусти: worktree-sim.sh template-init"
  udid="${info%%|*}"
  boot_and_attach "$udid"
  run_flutter_on_udid "$udid" "${1:-240}"
}

cmd_template_seal() {
  local info udid
  info="$(resolve_template_info)"
  [ -n "$info" ] || die "Эталон $TEMPLATE_NAME не найден"
  udid="${info%%|*}"
  local orca_bin=""
  if orca_bin="$(resolve_orca_bin)"; then
    "$orca_bin" emulator shutdown --device "$udid" --worktree current --json >/dev/null 2>&1 \
      || "$orca_bin" emulator shutdown --device "$udid" --json >/dev/null 2>&1 \
      || true
  fi
  xcrun simctl shutdown "$udid" >/dev/null 2>&1 || true
  node -e '
    console.log(JSON.stringify({
      ok: true,
      name: process.argv[1],
      udid: process.argv[2],
      state: "Shutdown",
      readyForCloning: true
    }, null, 2));
  ' "$TEMPLATE_NAME" "$udid"
}

cmd_ensure() {
  local wait_sec="1800" skip_slot="false"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --wait-sec) wait_sec="$2"; shift 2 ;;
      --no-slot) skip_slot="true"; shift ;;
      *) die "Неизвестный аргумент: $1" ;;
    esac
  done

  local root wt_name sim_name meta udid="" template_udid="" cloned="false"
  root="$(worktree_root)"
  wt_name="$(basename "$root")"
  sim_name="orca-wt-${wt_name}"
  meta="$root/.orca/simulator.json"
  ensure_git_exclude

  if [ "$skip_slot" != "true" ]; then
    acquire_sim_slot "$root" "$wait_sec"
  fi

  if udid="$(resolve_worktree_udid)"; then
    :
  else
    local existing
    existing="$(find_sim "$sim_name")"
    if [ -n "$existing" ]; then
      udid="${existing%%|*}"
    else
      local tpl_info tpl_state
      tpl_info="$(resolve_template_info)"
      if [ -n "$tpl_info" ]; then
        template_udid="${tpl_info%%|*}"
        tpl_state="${tpl_info#*|}"
        tpl_state="${tpl_state%%|*}"
        if [ "$tpl_state" != "Shutdown" ]; then
          release_sim_slot "$root"
          die "Эталонный симулятор $TEMPLATE_NAME ($template_udid) сейчас в состоянии $tpl_state. Зафиксируй его командой: ~/orca-plugins/workflow-view/scripts/worktree-sim.sh template-seal"
        fi
        udid="$(xcrun simctl clone "$template_udid" "$sim_name")"
        cloned="true"
      else
        local dt rt
        dt="$(resolve_default_device_type)"
        rt="$(resolve_default_runtime)"
        [ -n "$dt" ] && [ -n "$rt" ] || { release_sim_slot "$root"; die "Не найден доступный iOS Simulator runtime/deviceType в Xcode"; }
        udid="$(xcrun simctl create "$sim_name" "$dt" "$rt")"
      fi
    fi
  fi

  mkdir -p "$root/.orca/sim-evidence"
  write_json "$meta" "$(node -e '
    console.log(JSON.stringify({
      udid: process.argv[1],
      name: process.argv[2],
      worktree: process.argv[3],
      templateUdid: process.argv[4] || null,
      updatedAt: new Date().toISOString()
    }, null, 2));
  ' "$udid" "$sim_name" "$root" "$template_udid")"

  boot_and_attach "$udid"
  node -e '
    console.log(JSON.stringify({
      ok: true,
      udid: process.argv[1],
      name: process.argv[2],
      worktree: process.argv[3],
      clonedFromTemplate: process.argv[4] === "true",
      evidenceDir: process.argv[5],
      logFile: process.argv[6]
    }, null, 2));
  ' "$udid" "$sim_name" "$root" "$cloned" "$root/.orca/sim-evidence" "$root/.orca/sim-evidence/flutter.log"
}

cmd_launch() {
  local wait_sec="180" slot_wait="1800"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --wait-sec) wait_sec="$2"; shift 2 ;;
      --slot-wait-sec) slot_wait="$2"; shift 2 ;;
      *) die "Неизвестный аргумент: $1" ;;
    esac
  done
  local root udid
  root="$(worktree_root)"
  acquire_sim_slot "$root" "$slot_wait"
  if ! udid="$(resolve_worktree_udid)"; then
    cmd_ensure --no-slot >/dev/null
    udid="$(resolve_worktree_udid)"
  else
    boot_and_attach "$udid"
  fi
  run_flutter_on_udid "$udid" "$wait_sec"
}

# Быстро открывает уже собранный и установленный клон этого worktree в Orca БЕЗ пересборки Xcode.
cmd_reopen() {
  local bundle_id="" skip_slot="false"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --bundle-id) bundle_id="$2"; shift 2 ;;
      --no-slot) skip_slot="true"; shift ;;
      *) die "Неизвестный аргумент: $1" ;;
    esac
  done
  local root main_root udid
  root="$(worktree_root)"
  main_root="$(main_repo_root)"
  udid="$(resolve_worktree_udid)" || die "Клон симулятора для этого worktree ещё не создан. Сначала запусти ensure/launch."
  if [ "$skip_slot" != "true" ]; then
    acquire_sim_slot "$root" 600
  fi
  boot_and_attach "$udid"
  [ -n "$bundle_id" ] || bundle_id="$(resolve_bundle_id "$root" "$main_root")"
  local launched_app="false"
  if [ -n "$bundle_id" ]; then
    if xcrun simctl launch "$udid" "$bundle_id" >/dev/null 2>&1; then
      launched_app="true"
    fi
  fi
  node -e '
    console.log(JSON.stringify({
      ok: true,
      udid: process.argv[1],
      bundleId: process.argv[2] || null,
      launchedInstalledApp: process.argv[3] === "true"
    }, null, 2));
  ' "$udid" "$bundle_id" "$launched_app"
}

cmd_record_start() {
  local label="${1:-flow-$(date +%H%M%S)}"
  local safe_label root udid out
  safe_label="$(printf '%s' "$label" | tr -cs 'A-Za-z0-9._-' '-')"
  root="$(worktree_root)"
  udid="$(resolve_worktree_udid)" || die "Симулятор для этого worktree не инициализирован"
  stop_video_internal "$root" >/dev/null || true
  mkdir -p "$root/.orca/sim-evidence"
  out="$root/.orca/sim-evidence/${safe_label}.mp4"
  rm -f "$out"
  nohup xcrun simctl io "$udid" recordVideo --codec=h264 --force "$out" </dev/null >/dev/null 2>&1 &
  echo $! > "$root/.orca/sim-video.pid"
  printf '%s' "$out" > "$root/.orca/sim-video.path"
  sleep 1
  node -e 'console.log(JSON.stringify({ ok: true, udid: process.argv[1], videoPath: process.argv[2], pid: Number(process.argv[3]) }, null, 2))' "$udid" "$out" "$(cat "$root/.orca/sim-video.pid")"
}

cmd_record_stop() {
  local root video_path
  root="$(worktree_root)"
  video_path="$(stop_video_internal "$root")"
  node -e 'console.log(JSON.stringify({ ok: true, videoPath: process.argv[1] || null }, null, 2))' "$video_path"
}

cmd_screenshot() {
  local label="${1:-step-$(date +%H%M%S)}"
  local safe_label
  safe_label="$(printf '%s' "$label" | tr -cs 'A-Za-z0-9._-' '-')"
  local root udid out
  root="$(worktree_root)"
  udid="$(resolve_worktree_udid)" || die "Симулятор для этого worktree не инициализирован. Запусти: worktree-sim.sh ensure"
  mkdir -p "$root/.orca/sim-evidence"
  out="$root/.orca/sim-evidence/${safe_label}.png"
  xcrun simctl io "$udid" screenshot "$out" >/dev/null
  echo "$out"
}

cmd_logs() {
  local lines="120" pattern=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --lines) lines="$2"; shift 2 ;;
      --grep) pattern="$2"; shift 2 ;;
      *) die "Неизвестный аргумент: $1" ;;
    esac
  done
  local log_file
  log_file="$(worktree_root)/.orca/sim-evidence/flutter.log"
  [ -f "$log_file" ] || die "Лог $log_file не найден (приложение ещё не запускалось)"
  if [ -n "$pattern" ]; then
    grep -E "$pattern" "$log_file" | tail -n "$lines" || true
  else
    tail -n "$lines" "$log_file"
  fi
}

cmd_syslogs() {
  local last="2m" predicate=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --last) last="$2"; shift 2 ;;
      --predicate) predicate="$2"; shift 2 ;;
      *) die "Неизвестный аргумент: $1" ;;
    esac
  done
  local udid
  udid="$(resolve_worktree_udid)" || die "Симулятор для этого worktree не инициализирован"
  if [ -n "$predicate" ]; then
    xcrun simctl spawn "$udid" log show --style compact --last "$last" --predicate "$predicate" | tail -n 200
  else
    xcrun simctl spawn "$udid" log show --style compact --last "$last" | tail -n 200
  fi
}

cmd_status() {
  local root meta pid_file udid="" info="" state="missing" name="" pid="" running="false"
  root="$(worktree_root)"
  meta="$root/.orca/simulator.json"
  pid_file="$root/.orca/sim-app.pid"
  if udid="$(resolve_worktree_udid 2>/dev/null)"; then
    info="$(find_sim "$udid")"
    state="${info#*|}"
    state="${state%%|*}"
    name="${info##*|}"
  fi
  if [ -f "$pid_file" ]; then
    pid="$(cat "$pid_file" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      running="true"
    fi
  fi
  local tpl_info tpl_udid="" tpl_state="missing"
  tpl_info="$(resolve_template_info)"
  if [ -n "$tpl_info" ]; then
    tpl_udid="${tpl_info%%|*}"
    tpl_state="${tpl_info#*|}"
    tpl_state="${tpl_state%%|*}"
  fi
  node -e '
    console.log(JSON.stringify({
      worktree: process.argv[1],
      simulator: process.argv[2] ? { udid: process.argv[2], name: process.argv[3], state: process.argv[4] } : null,
      flutterRun: { pid: process.argv[5] ? Number(process.argv[5]) : null, running: process.argv[6] === "true" },
      template: process.argv[7] ? { name: "orca-base-template", udid: process.argv[7], state: process.argv[8] } : null,
      evidenceDir: process.argv[1] + "/.orca/sim-evidence"
    }, null, 2));
  ' "$root" "$udid" "$name" "$state" "$pid" "$running" "$tpl_udid" "$tpl_state"
}

cmd_stop() {
  local do_shutdown="false" do_release="false"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --shutdown) do_shutdown="true"; shift ;;
      --release) do_release="true"; shift ;;
      *) die "Неизвестный аргумент: $1" ;;
    esac
  done
  local root pid_file udid=""
  root="$(worktree_root)"
  stop_video_internal "$root" >/dev/null || true
  pid_file="$root/.orca/sim-app.pid"
  if [ -f "$pid_file" ]; then
    local pid
    pid="$(cat "$pid_file" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
    fi
    rm -f "$pid_file"
  fi
  if [ "$do_shutdown" = "true" ] && udid="$(resolve_worktree_udid 2>/dev/null)"; then
    local orca_bin=""
    if orca_bin="$(resolve_orca_bin)"; then
      "$orca_bin" emulator shutdown --device "$udid" --worktree current --json >/dev/null 2>&1 || true
    fi
    xcrun simctl shutdown "$udid" >/dev/null 2>&1 || true
  fi
  if [ "$do_release" = "true" ] || [ "$do_shutdown" = "true" ]; then
    release_sim_slot "$root"
  fi
  echo '{"ok":true}'
}

# Завершает проверку: финализирует видео, гасит flutter run, переводит клон в Shutdown
# (НЕ удаляя клон — приложение остаётся установлено внутри!) и освобождает глобальный слот sim.
cmd_finish() {
  local root udid="" video_path=""
  root="$(worktree_root)"
  video_path="$(stop_video_internal "$root")"
  udid="$(resolve_worktree_udid 2>/dev/null || true)"
  cmd_stop --shutdown --release >/dev/null
  node -e '
    console.log(JSON.stringify({
      ok: true,
      udid: process.argv[1] || null,
      state: "Shutdown",
      clonePreserved: true,
      slotReleased: true,
      videoPath: process.argv[2] || null,
      reopenHint: "~/orca-plugins/workflow-view/scripts/worktree-sim.sh reopen"
    }, null, 2));
  ' "$udid" "$video_path"
}

cmd_delete() {
  local confirmed="false"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --yes) confirmed="true"; shift ;;
      *) die "Неизвестный аргумент: $1" ;;
    esac
  done
  [ "$confirmed" = "true" ] || die "Удаление клона требует явного подтверждения человека и флага --yes"
  local root udid=""
  root="$(worktree_root)"
  cmd_stop --shutdown --release >/dev/null
  if udid="$(resolve_worktree_udid 2>/dev/null)"; then
    xcrun simctl delete "$udid"
  fi
  rm -f "$root/.orca/simulator.json"
  node -e 'console.log(JSON.stringify({ ok: true, deletedUdid: process.argv[1] || null }, null, 2))' "$udid"
}

cmd_queue() {
  [ -x "$SLOT_SCRIPT" ] || die "machine-slot.sh не найден"
  "$SLOT_SCRIPT" status
}

usage() {
  cat <<'EOF'
Использование: worktree-sim.sh <команда> [опции]

Эталонный симулятор (один раз на машину):
  template-init [--device-type <id>] [--runtime <id>]  Создать и открыть эталон orca-base-template в Orca
  template-launch                                      Запустить Flutter-приложение на эталоне (для логина/настройки)
  template-seal                                        Зафиксировать эталон (Shutdown) для клонирования

Изолированный симулятор текущего worktree (через глобальную очередь пула sim):
  ensure [--wait-sec 1800] [--no-slot]                 Занять слот sim, клонировать/поднять свой симулятор в Orca
  launch [--wait-sec 180]                              Подхватить CoW-кэш ios/Pods и запустить flutter run на своём UDID
  record-start [имя]                                   Начать запись видео экрана в .orca/sim-evidence/<имя>.mp4
  record-stop                                          Остановить и финализировать запись видео
  screenshot <имя>                                     Снять скриншот в .orca/sim-evidence/<имя>.png
  logs [--lines 120] [--grep <regex>]                  Прочитать логи Flutter / сети / метрик
  syslogs [--last 2m] [--predicate '...']              Прочитать системные логи iOS этого UDID
  finish                                               Завершить видео, погасить симулятор в Shutdown (БЕЗ удаления клона) и освободить слот
  reopen [--bundle-id <id>] [--no-slot]                Быстро поднять уже собранный клон и запустить установленное .app без rebuild
  status                                               Показать UDID, состояние симулятора, PID и эталон
  queue                                                Показать очередь глобальных слотов (sim / test / analyze)
  stop [--shutdown] [--release]                        Остановить flutter run (опц. погасить симулятор / освободить слот)
  delete --yes                                         Удалить клон симулятора (ТОЛЬКО после подтверждения человека)
EOF
}

cmd="${1:-help}"
shift || true
case "$cmd" in
  template-init)   cmd_template_init "$@" ;;
  template-launch) cmd_template_launch "$@" ;;
  template-seal)   cmd_template_seal "$@" ;;
  ensure)          cmd_ensure "$@" ;;
  launch)          cmd_launch "$@" ;;
  reopen)          cmd_reopen "$@" ;;
  record-start)    cmd_record_start "$@" ;;
  record-stop)     cmd_record_stop "$@" ;;
  screenshot)      cmd_screenshot "$@" ;;
  logs)            cmd_logs "$@" ;;
  syslogs)         cmd_syslogs "$@" ;;
  finish)          cmd_finish "$@" ;;
  status)          cmd_status "$@" ;;
  queue)           cmd_queue "$@" ;;
  stop)            cmd_stop "$@" ;;
  delete)          cmd_delete "$@" ;;
  help|-h|--help)  usage ;;
  *)               die "Неизвестная команда: $cmd (см. worktree-sim.sh --help)" ;;
esac
