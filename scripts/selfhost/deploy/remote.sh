#!/usr/bin/env bash
# PrismAgent 自托管：服务器端操作。由本机 scripts/selfhost/deploy.mjs 上传后以 sudo 执行，
# 也随发布包放在 /opt/prismagent/current/deploy/remote.sh，供 systemd 备份定时器和手工运维使用。
#
#   remote.sh probe                                  以登录用户执行：报告 node/npm 路径、sudo 和现有状态
#   remote.sh bootstrap --node P --npm P             建用户、目录，安置 node；幂等
#   remote.sh secrets   < secrets.env                写入 /etc/prismagent/secrets.env（root 0600）；只报告是否变化
#   remote.sh configure --port N --public-origin U [--upstream-mode live|fake]
#   remote.sh unpack TARBALL NAME --registry URL     解包到 releases/NAME，按锁文件安装或复用依赖
#   remote.sh install-units NAME                     安装/更新 systemd unit，启用服务和备份定时器
#   remote.sh activate NAME                          切换 current、重启、健康检查；失败自动回滚
#   remote.sh rollback                               回到上一个成功发布
#   remote.sh health                                 只做健康检查
#   remote.sh backup                                 一致性快照（短暂停服复制），保留 7 份
#   remote.sh restore SNAPSHOT.tar.gz                从快照恢复（会先给当前数据再做一份快照）
#   remote.sh status
#
# 输出只含路径、发布名、状态和计数，不含密钥和用户内容。
set -Eeuo pipefail
umask 022

ROOT=/opt/prismagent
RELEASES=$ROOT/releases
DEPS=$ROOT/deps
NODE=$ROOT/node/bin/node
ETC=/etc/prismagent
SECRETS=$ETC/secrets.env
RUNTIME_ENV=$ETC/runtime.env
HEALTH_COOKIE=$ETC/health.cookie
HISTORY=$ROOT/history
DATA=/var/lib/prismagent
BACKUPS=/var/backups/prismagent
SERVICE=prismagent.service
KEEP_RELEASES=${PRISM_KEEP_RELEASES:-5}
KEEP_BACKUPS=${PRISM_KEEP_BACKUPS:-7}
SECRET_NAMES="SESSION_HMAC_KEY ADMIN_TOKEN DEEPSEEK_API_KEY ZHIHU_ACCESS_SECRET MODEL_CREDENTIAL_KEY"
NAME_RE='^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$'
# 临时文件统一放在这个仅本用户可读的目录，退出时删除。
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

say() { printf 'prismagent-deploy %s\n' "$*"; }
die() { say "error: $*" >&2; exit 1; }
need_root() { [[ $EUID -eq 0 ]] || die "must run as root (sudo)"; }
check_name() { [[ $1 =~ $NAME_RE ]] || die "invalid release name"; }

# 内容相同则不动，返回 0 表示有变化。
install_if_changed() { # src dest mode owner
  local src=$1 dest=$2 mode=$3 owner=$4
  if [[ -f $dest ]] && cmp -s "$src" "$dest"; then
    chmod "$mode" "$dest"; chown "$owner" "$dest"; return 1
  fi
  install -m "$mode" -o "${owner%%:*}" -g "${owner##*:}" "$src" "$dest.new"
  mv -f "$dest.new" "$dest"
  return 0
}

runtime_port() {
  local port=8788
  if [[ -f $RUNTIME_ENV ]]; then
    port=$(sed -n 's/^PRISM_PORT=\([0-9][0-9]*\)$/\1/p' "$RUNTIME_ENV" | tail -1)
    port=${port:-8788}
  fi
  printf '%s' "$port"
}

cmd_probe() {
  local node npm
  node=$(command -v node || true)
  npm=$(command -v npm || true)
  # 非交互 ssh 不一定加载 nvm；退回到 ~/.nvm 下最新的 22.x 及以上版本。
  if [[ -z $node ]]; then
    local candidate
    candidate=$(ls -1d "$HOME"/.nvm/versions/node/v*/bin/node 2>/dev/null | sort -V | tail -1 || true)
    if [[ -n $candidate ]]; then node=$candidate; npm=$(dirname "$candidate")/npm; fi
  fi
  [[ -n $node ]] && node=$(readlink -f "$node")
  [[ -n $npm ]] && npm=$(readlink -f "$npm")
  printf 'node=%s\n' "$node"
  printf 'node_version=%s\n' "$([[ -n $node ]] && "$node" -v || true)"
  printf 'npm=%s\n' "$npm"
  printf 'glibc=%s\n' "$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{print $2}')"
  printf 'arch=%s\n' "$(uname -m)"
  printf 'sudo=%s\n' "$(sudo -n true 2>/dev/null && echo ok || echo no)"
  printf 'secrets=%s\n' "$(sudo -n test -f "$SECRETS" 2>/dev/null && echo present || echo missing)"
  printf 'current=%s\n' "$(basename "$(readlink "$ROOT/current" 2>/dev/null || echo none)")"
  printf 'curl=%s\n' "$(command -v curl >/dev/null && echo ok || echo missing)"
}

cmd_bootstrap() {
  need_root
  local node='' npm=''
  while [[ $# -gt 0 ]]; do
    case $1 in
      --node) node=$2; shift 2 ;;
      --npm) npm=$2; shift 2 ;;
      *) die "unknown option $1" ;;
    esac
  done
  [[ -x $node ]] || die "node binary not found"
  [[ -f $npm ]] || die "npm cli not found"
  local major
  major=$("$node" -p 'process.versions.node.split(".").map(Number).reduce((a,b,i)=>i<2?a*1000+b:a,0)')
  (( major >= 22012 )) || die "node >= 22.12 required"
  command -v curl >/dev/null || die "curl is required"

  if ! id prismagent >/dev/null 2>&1; then
    useradd --system --user-group --home-dir "$DATA" --no-create-home --shell /sbin/nologin prismagent
    say "user prismagent created"
  fi
  install -d -o root -g root -m 0755 "$ROOT" "$RELEASES" "$DEPS" "$ROOT/node" "$ROOT/node/bin" "$ETC"
  install -d -o prismagent -g prismagent -m 0700 "$DATA"
  install -d -o root -g root -m 0700 "$BACKUPS" /var/cache/prismagent-npm
  # 服务用户进不了 /home；装在用户目录（如 nvm）的 node 复制一份到 /opt。
  case $node in
    /home/*|/root/*)
      if install_if_changed "$node" "$NODE" 0755 root:root; then say "node copied to $NODE"; fi ;;
    *)
      if [[ $(readlink "$NODE" 2>/dev/null) != "$node" ]]; then ln -sfn "$node" "$NODE"; say "node linked to $node"; fi ;;
  esac
  printf '%s\n' "$npm" > "$ROOT/npm-cli.path"
  say "bootstrap ok node=$("$NODE" -v)"
}

cmd_secrets() {
  need_root
  install -d -o root -g root -m 0755 "$ETC"
  local tmp=$WORK/secrets.env
  (umask 077; cat > "$tmp")
  # 只校验键名：每个约定的键恰好一次，不允许其他键。
  local keys expected
  keys=$(grep -Ev '^[[:space:]]*(#|$)' "$tmp" | sed -n 's/^\([A-Z_][A-Z0-9_]*\)=.*/\1/p' | sort | tr '\n' ' ')
  expected=$(printf '%s\n' $SECRET_NAMES | sort | tr '\n' ' ')
  [[ $keys == "$expected" ]] || die "secrets file must define exactly: $SECRET_NAMES"
  [[ $(grep -Ev '^[[:space:]]*(#|$)' "$tmp" | wc -l) -eq 5 ]] || die "secrets file has unexpected lines"
  if install_if_changed "$tmp" "$SECRETS" 0600 root:root; then say "secrets updated"; touch "$ROOT/.restart-required"; else say "secrets unchanged"; fi
}

cmd_configure() {
  need_root
  local port=8788 origin='' mode=live
  while [[ $# -gt 0 ]]; do
    case $1 in
      --port) port=$2; shift 2 ;;
      --public-origin) origin=$2; shift 2 ;;
      --upstream-mode) mode=$2; shift 2 ;;
      *) die "unknown option $1" ;;
    esac
  done
  [[ $port =~ ^[0-9]+$ ]] && (( port > 0 && port < 65536 )) || die "invalid port"
  [[ -z $origin || $origin =~ ^https?://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || die "invalid public origin"
  [[ $mode == live || $mode == fake ]] || die "invalid upstream mode"
  local tmp=$WORK/runtime.env
  {
    echo "# 由 remote.sh configure 生成；不含密钥。"
    echo "PRISM_PORT=$port"
    echo "PRISM_DATA_DIR=$DATA"
    [[ -n $origin ]] && echo "PRISM_PUBLIC_ORIGIN=$origin"
    [[ $mode == fake ]] && echo "PRISM_UPSTREAM_MODE=fake"
    echo "PRISM_STATS_MINUTES=10"
  } > "$tmp"
  if install_if_changed "$tmp" "$RUNTIME_ENV" 0644 root:root; then say "runtime.env updated"; touch "$ROOT/.restart-required"; else say "runtime.env unchanged"; fi
  rm -f "$tmp"
}

cmd_unpack() {
  need_root
  local tarball=$1 name=$2; shift 2
  local registry=https://registry.npmmirror.com
  while [[ $# -gt 0 ]]; do
    case $1 in
      --registry) registry=$2; shift 2 ;;
      *) die "unknown option $1" ;;
    esac
  done
  check_name "$name"
  [[ -f $tarball ]] || die "tarball not found"
  local dest=$RELEASES/$name sha
  sha=$(sha256sum "$tarball" | cut -d' ' -f1)
  if [[ -d $dest ]]; then
    [[ $(cat "$dest/.tarball.sha256" 2>/dev/null) == "$sha" ]] || die "release $name exists with different content"
    say "release $name already unpacked"
    return 0
  fi
  local partial=$dest.partial
  rm -rf "$partial"
  install -d -m 0755 "$partial"
  tar -xzf "$tarball" -C "$partial" --no-same-owner --no-same-permissions
  local commit
  commit=$("$NODE" -p 'require(process.argv[1]).commit' "$partial/manifest.json")
  [[ ${commit:0:12} == "${name##*-}" ]] || die "manifest commit does not match release name"

  local lock
  lock=$(sha256sum "$partial/runner/package-lock.json" | cut -c1-16)
  local depdir=$DEPS/$lock
  if [[ ! -d $depdir/node_modules ]]; then
    local npm
    npm=$(cat "$ROOT/npm-cli.path")
    rm -rf "$depdir.partial"
    install -d -m 0755 "$depdir.partial"
    cp "$partial/runner/package.json" "$partial/runner/package-lock.json" "$depdir.partial/"
    say "installing runner dependencies lock=$lock registry=$registry"
    # 不运行依赖的安装脚本；workerd 的二进制来自 @cloudflare/workerd-linux-64 包本身。
    (cd "$depdir.partial" && HOME=/root PATH="$(dirname "$NODE"):$PATH" npm_config_cache=/var/cache/prismagent-npm \
      "$NODE" "$npm" ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error --registry="$registry" >/dev/null)
    "$depdir.partial/node_modules/@cloudflare/workerd-linux-64/bin/workerd" --version >/dev/null || die "workerd binary is not runnable on this host"
    mv "$depdir.partial" "$depdir"
  else
    say "reusing runner dependencies lock=$lock"
  fi
  ln -s "$depdir/node_modules" "$partial/runner/node_modules"
  printf '%s\n' "$sha" > "$partial/.tarball.sha256"
  chown -R root:root "$partial"
  chmod -R u=rwX,go=rX "$partial"
  mv "$partial" "$dest"
  say "release $name unpacked"
}

cmd_install_units() {
  need_root
  local name=$1
  check_name "$name"
  local dir=$RELEASES/$name/deploy changed=0
  for unit in prismagent.service prismagent-backup.service prismagent-backup.timer; do
    if install_if_changed "$dir/$unit" "/etc/systemd/system/$unit" 0644 root:root; then changed=1; say "unit $unit updated"; fi
  done
  if (( changed )); then systemctl daemon-reload; touch "$ROOT/.restart-required"; fi
  systemctl enable prismagent.service prismagent-backup.timer >/dev/null 2>&1
  systemctl start prismagent-backup.timer
  say "units ok"
}

health() {
  local port tries=${1:-60} body hdr status cookie
  port=$(runtime_port)
  local base=http://127.0.0.1:$port
  body=$WORK/health.body; hdr=$WORK/health.headers
  local i
  for (( i = 0; i < tries; i++ )); do
    status=$(curl -s -o "$body" -D "$hdr" -w '%{http_code}' --max-time 5 "$base/" || true)
    if [[ $status == 200 ]] && grep -qi '^content-type: text/html' "$hdr" && grep -qi '^cache-control: no-cache' "$hdr"; then break; fi
    sleep 1
  done
  (( i < tries )) || { say "health: homepage failed status=$status"; return 1; }
  cookie=$(cat "$HEALTH_COOKIE" 2>/dev/null || true)
  status=$(curl -s -o "$body" -D "$hdr" -w '%{http_code}' --max-time 10 -X POST \
    ${cookie:+-H "Cookie: $cookie"} -H 'X-Forwarded-For: 127.0.0.1' "$base/api/session" || true)
  if [[ $status != 200 ]] || ! grep -q '"ok":true' "$body"; then say "health: session failed status=$status"; return 1; fi
  cookie=$(sed -n 's/^[Ss]et-[Cc]ookie: \(prism_session=[^;]*\);.*/\1/p' "$hdr" | tail -1)
  if [[ -n $cookie ]]; then (umask 077; printf '%s\n' "$cookie" > "$HEALTH_COOKIE"); fi
  status=$(curl -s -o "$body" -w '%{http_code}' --max-time 10 ${cookie:+-H "Cookie: $cookie"} "$base/api/workspace" || true)
  if [[ $status != 200 ]] || ! grep -q '"ok":true' "$body"; then say "health: workspace failed status=$status"; return 1; fi
  say "health ok"
}

switch_to() { # release dir (absolute)
  ln -sfn "$1" "$ROOT/current.new"
  mv -Tf "$ROOT/current.new" "$ROOT/current"
}

# 先清掉失败计数（否则连续失败后会触发 StartLimit 拒绝启动），启动失败交给健康检查判定。
restart_service() {
  systemctl reset-failed "$SERVICE" >/dev/null 2>&1 || true
  systemctl restart "$SERVICE" >/dev/null 2>&1 || true
}
start_service() {
  systemctl reset-failed "$SERVICE" >/dev/null 2>&1 || true
  systemctl start "$SERVICE" >/dev/null 2>&1 || true
}

recent_logs() {
  # 运行器日志按白名单输出，可以直接带回本机排障。
  journalctl -u "$SERVICE" -n 20 --no-pager -o cat 2>/dev/null | sed 's/^/  | /' || true
}

prune() {
  local current keep=() dir
  current=$(readlink -f "$ROOT/current")
  mapfile -t keep < <( { tac "$HISTORY" 2>/dev/null | awk '{print $2}' | awk '!seen[$0]++' | head -n "$KEEP_RELEASES"; basename "$current"; } )
  for dir in "$RELEASES"/*; do
    [[ -d $dir ]] || continue
    local name
    name=$(basename "$dir")
    [[ $name == *.partial ]] && { rm -rf "$dir"; continue; }
    if ! printf '%s\n' "${keep[@]}" | grep -qx "$name"; then rm -rf "$dir"; say "pruned release $name"; fi
  done
  for dir in "$DEPS"/*; do
    [[ -d $dir ]] || continue
    if ! find "$RELEASES" -maxdepth 3 -lname "$dir/node_modules" | grep -q .; then rm -rf "$dir"; say "pruned deps $(basename "$dir")"; fi
  done
}

cmd_activate() {
  need_root
  local name=$1
  check_name "$name"
  local target=$RELEASES/$name previous=''
  [[ -d $target ]] || die "release $name not unpacked"
  [[ -f $SECRETS ]] || die "secrets missing; run secrets first"
  # 首次部署时还没有 current；readlink -f 对不存在的路径也会返回路径本身，所以先判断是否为软链接。
  if [[ -L $ROOT/current ]]; then previous=$(readlink -f "$ROOT/current"); fi
  [[ $previous == "$RELEASES"/* ]] || previous=''
  if [[ $previous == "$target" && ! -e $ROOT/.restart-required ]] && systemctl is-active --quiet "$SERVICE" && health 5 >/dev/null; then
    say "release $name already active"
    return 0
  fi
  switch_to "$target"
  rm -f "$ROOT/.restart-required"
  restart_service
  if health 60; then
    printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$name" >> "$HISTORY"
    prune
    say "active $name"
    return 0
  fi
  say "release $name failed health check"
  recent_logs
  if [[ -n $previous && -d $previous && $previous != "$target" ]]; then
    switch_to "$previous"
    restart_service
    if health 60; then say "rolled back to $(basename "$previous")"; exit 3; fi
    say "rollback to $(basename "$previous") is also unhealthy"
    exit 4
  fi
  systemctl stop "$SERVICE" || true
  exit 4
}

cmd_rollback() {
  need_root
  local current name
  current=$(basename "$(readlink -f "$ROOT/current")")
  name=$(tac "$HISTORY" 2>/dev/null | awk '{print $2}' | grep -vx "$current" | while read -r n; do [[ -d $RELEASES/$n ]] && { echo "$n"; break; }; done)
  [[ -n $name ]] || die "no previous release to roll back to"
  switch_to "$RELEASES/$name"
  restart_service
  health 60 || { recent_logs; die "rolled back release $name is unhealthy"; }
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$name" >> "$HISTORY"
  say "rolled back to $name"
}

cmd_backup() {
  need_root
  install -d -o root -g root -m 0700 "$BACKUPS"
  local ts snap was_active started stopped_ms
  ts=$(date -u +%Y%m%dT%H%M%SZ)
  snap=$BACKUPS/$ts.partial
  rm -rf "$snap"
  install -d -m 0700 "$snap"
  was_active=0
  systemctl is-active --quiet "$SERVICE" && was_active=1
  started=$(date +%s%3N)
  # 停写：服务停止后 workerd 已关闭全部 SQLite 文件，整目录复制即为一致快照。
  (( was_active )) && systemctl stop "$SERVICE"
  cp -a "$DATA/." "$snap/" || { (( was_active )) && start_service; die "copy failed"; }
  (( was_active )) && start_service
  stopped_ms=$(( $(date +%s%3N) - started ))
  "$NODE" "$ROOT/current/runner/backup.mjs" verify "$snap" || { rm -rf "$snap"; die "snapshot verification failed"; }
  tar -czf "$BACKUPS/$ts.tar.gz.partial" -C "$snap" .
  mv "$BACKUPS/$ts.tar.gz.partial" "$BACKUPS/$ts.tar.gz"
  (cd "$BACKUPS" && sha256sum "$ts.tar.gz" > "$ts.tar.gz.sha256")
  chmod 0600 "$BACKUPS/$ts.tar.gz" "$BACKUPS/$ts.tar.gz.sha256"
  rm -rf "$snap"
  local old
  ls -1 "$BACKUPS" | grep -E '^[0-9]{8}T[0-9]{6}Z\.tar\.gz$' | sort | head -n -"$KEEP_BACKUPS" | while read -r old; do
    rm -f "$BACKUPS/$old" "$BACKUPS/$old.sha256"; say "backup pruned $old"
  done
  say "backup $ts.tar.gz size=$(stat -c %s "$BACKUPS/$ts.tar.gz") downtime_ms=$stopped_ms"
  if (( was_active )); then health 30 >/dev/null || die "service unhealthy after backup"; fi
}

cmd_restore() {
  need_root
  local archive=$1
  [[ -f $archive ]] || die "snapshot not found"
  if [[ -f $archive.sha256 ]]; then (cd "$(dirname "$archive")" && sha256sum -c --quiet "$(basename "$archive").sha256") || die "checksum mismatch"; fi
  local staging
  staging=$(mktemp -d /var/lib/prismagent-restore.XXXXXX)
  tar -xzf "$archive" -C "$staging" --no-same-owner
  "$NODE" "$ROOT/current/runner/backup.mjs" verify "$staging" || { rm -rf "$staging"; die "snapshot is not consistent"; }
  # 恢复前先给当前数据再留一份，便于撤销。
  cmd_backup
  systemctl stop "$SERVICE"
  local aside
  aside=/var/lib/prismagent-before-restore-$(date -u +%Y%m%dT%H%M%SZ)
  mv "$DATA" "$aside"
  mv "$staging" "$DATA"
  chown -R prismagent:prismagent "$DATA"
  chmod 0700 "$DATA"
  start_service
  health 60 || { recent_logs; die "service unhealthy after restore; previous data kept at $aside"; }
  say "restored from $(basename "$archive"); previous data kept at $aside"
}

cmd_status() {
  printf 'current=%s\n' "$(basename "$(readlink -f "$ROOT/current" 2>/dev/null || echo none)")"
  printf 'service=%s\n' "$(systemctl is-active "$SERVICE" 2>/dev/null || true)"
  printf 'backup_timer=%s\n' "$(systemctl is-active prismagent-backup.timer 2>/dev/null || true)"
  printf 'releases=%s\n' "$(ls -1 "$RELEASES" 2>/dev/null | tr '\n' ' ')"
  printf 'backups=%s\n' "$(ls -1 "$BACKUPS" 2>/dev/null | grep -c '\.tar\.gz$' || true)"
  tail -n 5 "$HISTORY" 2>/dev/null | sed 's/^/history /' || true
}

main() {
  local command=${1:-}
  [[ -n $command ]] || die "missing command"
  shift
  case $command in
    probe) cmd_probe "$@" ;;
    bootstrap) cmd_bootstrap "$@" ;;
    secrets) cmd_secrets "$@" ;;
    configure) cmd_configure "$@" ;;
    unpack) cmd_unpack "$@" ;;
    install-units) cmd_install_units "$@" ;;
    activate) cmd_activate "$@" ;;
    rollback) cmd_rollback "$@" ;;
    health) need_root; health 10 ;;
    backup) cmd_backup "$@" ;;
    restore) cmd_restore "$@" ;;
    status) cmd_status "$@" ;;
    *) die "unknown command $command" ;;
  esac
}

main "$@"
