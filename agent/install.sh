#!/bin/sh
# servermetric agent (smagent) installer for Linux and FreeBSD.
#
#   curl -fsSL https://github.com/<owner>/<repo>/releases/latest/download/install.sh | sudo sh
#   curl -fsSL .../install.sh | sudo sh -s -- --uninstall
#
# Env:
#   SMAGENT_REPO     GitHub repo "owner/name" (default: cybersamvel-ux/servermetric)
#   SMAGENT_VERSION  release tag, e.g. agent-v0.1.0 or 0.1.0 (default: latest release)
#   SMAGENT_SUMS     SHA256SUMS of that release, already signature-checked by the
#                    app: the download must match it. Without it the release's own
#                    SHA256SUMS is used, signature-checked when openssl can.
#
# Service managers: systemd, OpenRC (Alpine), runit (Void), SysV init, FreeBSD rc.d.
# Progress goes to stderr; the last line on stdout is the JSON of `smagent version`.
set -eu

REPO="${SMAGENT_REPO:-cybersamvel-ux/servermetric}"
VERSION="${SMAGENT_VERSION:-}"
BIN=/usr/local/bin/smagent
CONFIG_DIR=/etc/smagent
STATE_DIR=/var/lib/smagent
UNIT=/etc/systemd/system/smagent.service
OPENRC=/etc/init.d/smagent
SYSV=/etc/init.d/smagent
RUNIT=/etc/sv/smagent
BSDRC=/usr/local/etc/rc.d/smagent

# Public key that signs SHA256SUMS (same as in the agent and the app).
PUBKEY_PEM='-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAcGjqh+DVM72AQ43Xy/b8wubWOuUC0ANXpCeBLV6yodE=
-----END PUBLIC KEY-----'

log() { printf '%s\n' "smagent-install: $*" >&2; }
die() {
	log "ошибка / error: $*"
	printf '{"ok":false,"error":"%s","code":"%s"}\n' "$(printf '%s' "$*" | sed 's/\\/\\\\/g; s/"/\\"/g')" "${DIE_CODE:-FAILED}"
	exit 1
}

OS="$(uname -s)"

init_system() {
	if [ "$OS" = FreeBSD ]; then
		echo bsdrc
	elif [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
		echo systemd
	elif command -v openrc-run >/dev/null 2>&1 || [ -d /run/openrc ]; then
		echo openrc
	elif [ -d /etc/runit ] || [ -d /run/runit ]; then
		echo runit
	elif [ -d /etc/init.d ]; then
		echo sysv
	else
		echo none
	fi
}
INIT="$(init_system)"

require_root() {
	if [ "$(id -u)" -ne 0 ]; then
		DIE_CODE=NOT_ROOT die "нужны права root (запустите через sudo) / root required"
	fi
}

sha256_of() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$1" | cut -d' ' -f1
	elif command -v sha256 >/dev/null 2>&1; then
		sha256 -q "$1"
	elif command -v shasum >/dev/null 2>&1; then
		shasum -a 256 "$1" | cut -d' ' -f1
	else
		openssl dgst -sha256 "$1" | sed 's/.*= //'
	fi
}

stop_service() {
	case "$INIT" in
	systemd) systemctl stop smagent >/dev/null 2>&1 || true ;;
	openrc) rc-service smagent stop >/dev/null 2>&1 || true ;;
	runit) sv down smagent >/dev/null 2>&1 || true ;;
	sysv | bsdrc) service smagent stop >/dev/null 2>&1 || "$SYSV" stop >/dev/null 2>&1 || true ;;
	esac
}

uninstall() {
	require_root
	# The agent says on its way out that it was removed, not just stopped.
	if [ -d "$STATE_DIR" ]; then : >"$STATE_DIR/.removing" 2>/dev/null || true; fi
	stop_service
	case "$INIT" in
	systemd)
		systemctl disable smagent >/dev/null 2>&1 || true
		rm -f "$UNIT"
		systemctl daemon-reload >/dev/null 2>&1 || true
		;;
	openrc)
		rc-update del smagent default >/dev/null 2>&1 || true
		rm -f "$OPENRC"
		;;
	runit)
		rm -f /var/service/smagent /etc/runit/runsvdir/default/smagent
		rm -rf "$RUNIT"
		;;
	sysv)
		if command -v update-rc.d >/dev/null 2>&1; then update-rc.d -f smagent remove >/dev/null 2>&1 || true; fi
		if command -v chkconfig >/dev/null 2>&1; then chkconfig --del smagent >/dev/null 2>&1 || true; fi
		rm -f "$SYSV"
		;;
	bsdrc)
		sysrc -x smagent_enable >/dev/null 2>&1 || true
		rm -f "$BSDRC"
		;;
	esac
	rm -f "$BIN" "$BIN.prev"
	rm -rf "$CONFIG_DIR" "$STATE_DIR"
	# The limited sudo rule the app may have added.
	rm -f /etc/sudoers.d/smagent /usr/local/etc/sudoers.d/smagent
	log "smagent удалён / removed"
	printf '%s\n' '{"ok":true,"data":{"uninstalled":true}}'
}

detect_arch() {
	case "$(uname -m)" in
	x86_64 | amd64) echo amd64 ;;
	aarch64 | arm64) echo arm64 ;;
	armv7* | armv8l) echo armv7 ;;
	armv6*) echo armv6 ;;
	i386 | i486 | i586 | i686) echo 386 ;;
	*) return 1 ;;
	esac
}

download() { # url dest
	if command -v curl >/dev/null 2>&1; then
		curl -fsSL --retry 3 --connect-timeout 15 -o "$2" "$1"
	elif command -v wget >/dev/null 2>&1; then
		wget -q -T 30 -t 3 -O "$2" "$1"
	elif command -v fetch >/dev/null 2>&1; then
		fetch -q -o "$2" "$1"
	else
		die "нужен curl, wget или fetch / curl, wget or fetch required"
	fi
}

install_service() {
	case "$INIT" in
	systemd)
		cat >"$UNIT" <<'UNIT'
[Unit]
Description=servermetric agent (smagent)
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
User=root
ExecStart=/usr/local/bin/smagent daemon
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
		chmod 0644 "$UNIT"
		systemctl daemon-reload || die "systemctl daemon-reload"
		if systemctl is-active --quiet smagent; then systemctl restart smagent || die "systemctl restart smagent"; fi
		systemctl enable --now smagent >/dev/null 2>&1 || die "systemctl enable smagent"
		;;
	openrc)
		cat >"$OPENRC" <<'RC'
#!/sbin/openrc-run
name="smagent"
description="servermetric agent"
supervisor=supervise-daemon
command=/usr/local/bin/smagent
command_args="daemon"
respawn_delay=5
respawn_max=0
output_log=/var/log/smagent.log
error_log=/var/log/smagent.log

depend() {
	need net
	after docker
}
RC
		chmod 0755 "$OPENRC"
		rc-update add smagent default >/dev/null 2>&1 || true
		rc-service smagent restart >/dev/null 2>&1 || rc-service smagent start || die "rc-service smagent start"
		;;
	runit)
		mkdir -p "$RUNIT"
		cat >"$RUNIT/run" <<'RUN'
#!/bin/sh
exec /usr/local/bin/smagent daemon 2>&1
RUN
		chmod 0755 "$RUNIT/run"
		for d in /var/service /etc/runit/runsvdir/default; do
			if [ -d "$d" ] && [ ! -e "$d/smagent" ]; then ln -s "$RUNIT" "$d/smagent"; break; fi
		done
		sv restart smagent >/dev/null 2>&1 || true
		;;
	sysv)
		cat >"$SYSV" <<'SYSV'
#!/bin/sh
### BEGIN INIT INFO
# Provides:          smagent
# Required-Start:    $network $remote_fs
# Required-Stop:     $network $remote_fs
# Default-Start:     2 3 4 5
# Default-Stop:      0 1 6
# Short-Description: servermetric agent
### END INIT INFO
PID=/var/run/smagent.pid
start() {
	if [ -f "$PID" ] && kill -0 "$(cat "$PID")" 2>/dev/null; then return 0; fi
	# Restart the daemon whenever it exits (self-update, crash).
	nohup sh -c 'while :; do /usr/local/bin/smagent daemon; sleep 5; done' >>/var/log/smagent.log 2>&1 &
	echo $! >"$PID"
}
stop() {
	if [ -f "$PID" ]; then
		p="$(cat "$PID")"
		kill "$p" 2>/dev/null || true
		pkill -f '/usr/local/bin/smagent daemon' 2>/dev/null || true
		rm -f "$PID"
	fi
}
case "$1" in
start) start ;;
stop) stop ;;
restart) stop; sleep 1; start ;;
status) [ -f "$PID" ] && kill -0 "$(cat "$PID")" 2>/dev/null ;;
*) echo "usage: $0 start|stop|restart|status"; exit 2 ;;
esac
SYSV
		chmod 0755 "$SYSV"
		if command -v update-rc.d >/dev/null 2>&1; then update-rc.d smagent defaults >/dev/null 2>&1 || true
		elif command -v chkconfig >/dev/null 2>&1; then chkconfig --add smagent >/dev/null 2>&1 || true; fi
		"$SYSV" restart >/dev/null 2>&1 || die "$SYSV start"
		;;
	bsdrc)
		mkdir -p "$(dirname "$BSDRC")"
		cat >"$BSDRC" <<'BSD'
#!/bin/sh
# PROVIDE: smagent
# REQUIRE: NETWORKING
# KEYWORD: shutdown
. /etc/rc.subr
name="smagent"
rcvar="smagent_enable"
pidfile="/var/run/${name}.pid"
command="/usr/sbin/daemon"
# -r: restart the agent whenever it exits (self-update, crash).
command_args="-r -R 5 -P ${pidfile} -o /var/log/smagent.log /usr/local/bin/smagent daemon"
load_rc_config $name
: ${smagent_enable:="NO"}
run_rc_command "$1"
BSD
		chmod 0755 "$BSDRC"
		sysrc smagent_enable=YES >/dev/null
		service smagent restart >/dev/null 2>&1 || service smagent start || die "service smagent start"
		;;
	*)
		log "менеджер сервисов не найден: демон (алерты, push) не запущен / no service manager: daemon not started"
		return 0
		;;
	esac
	log "сервис smagent запущен ($INIT) / service started"
}

install_agent() {
	require_root
	case "$OS" in
	Linux) GOOS=linux ;;
	FreeBSD) GOOS=freebsd ;;
	*) die "поддерживаются Linux и FreeBSD; для Windows — install.ps1 / Linux and FreeBSD only; Windows uses install.ps1" ;;
	esac
	ARCH="$(detect_arch)" || die "неподдерживаемая архитектура / unsupported architecture: $(uname -m)"
	ASSET="smagent-$GOOS-$ARCH"

	if [ -n "$VERSION" ]; then
		case "$VERSION" in
		agent-v*) TAG="$VERSION" ;;
		v*) TAG="agent-$VERSION" ;;
		*) TAG="agent-v$VERSION" ;;
		esac
		BASE="https://github.com/$REPO/releases/download/$TAG"
	else
		BASE="https://github.com/$REPO/releases/latest/download"
	fi

	TMPD="$(mktemp -d "${TMPDIR:-/tmp}/smagent.XXXXXX")" || die "mktemp"
	trap 'rm -rf "$TMPD"' EXIT INT TERM

	# Trusted checksums: from the app (already signature-checked), or the release's own.
	if [ -n "${SMAGENT_SUMS:-}" ]; then
		printf '%s\n' "$SMAGENT_SUMS" >"$TMPD/SHA256SUMS"
	else
		download "$BASE/SHA256SUMS" "$TMPD/SHA256SUMS" || die "не удалось скачать SHA256SUMS / failed to download SHA256SUMS"
		if download "$BASE/SHA256SUMS.sig" "$TMPD/SHA256SUMS.sig" 2>/dev/null && command -v openssl >/dev/null 2>&1; then
			printf '%s\n' "$PUBKEY_PEM" >"$TMPD/pub.pem"
			if openssl pkeyutl -verify -pubin -inkey "$TMPD/pub.pem" -rawin -in "$TMPD/SHA256SUMS" -sigfile "$TMPD/SHA256SUMS.sig" >/dev/null 2>&1; then
				log "подпись релиза проверена / release signature OK"
			elif openssl version 2>/dev/null | grep -q '^OpenSSL [3-9]'; then
				die "подпись релиза не прошла проверку / release signature check FAILED"
			else
				log "openssl без ed25519: подпись не проверена, только SHA256 / signature not checked (old openssl), SHA256 only"
			fi
		else
			log "подпись не проверена (нет openssl или .sig), только SHA256 / signature not checked, SHA256 only"
		fi
	fi
	WANT="$(awk -v n="$ASSET" '$2 == n || $2 == "*" n {print $1}' "$TMPD/SHA256SUMS")"
	[ -n "$WANT" ] || die "в релизе нет $ASSET / release has no $ASSET"

	log "скачиваю / downloading $BASE/$ASSET"
	download "$BASE/$ASSET" "$TMPD/smagent" || die "не удалось скачать / failed to download $ASSET"
	GOT="$(sha256_of "$TMPD/smagent")"
	[ "$GOT" = "$WANT" ] || die "контрольная сумма не совпала / checksum mismatch ($ASSET)"
	chmod 0755 "$TMPD/smagent"

	OUT="$("$TMPD/smagent" version 2>/dev/null)" || die "скачанный бинарник не запускается / the binary doesn't start"
	case "$OUT" in
	*'"ok":true'*) ;;
	*) die "скачанный бинарник вернул неожиданный ответ / unexpected output" ;;
	esac

	mkdir -p "$(dirname "$BIN")" "$STATE_DIR"
	# A change on purpose: the running agent is not to raise the alarm about it.
	: >"$STATE_DIR/.self-update" 2>/dev/null || true
	# Replace atomically (works while the old binary is running).
	cp "$TMPD/smagent" "$BIN.new" || die "не удалось записать / failed to write $BIN.new"
	chmod 0755 "$BIN.new"
	mv -f "$BIN.new" "$BIN" || die "не удалось установить / failed to install $BIN"
	log "установлен / installed $BIN"

	mkdir -p "$CONFIG_DIR" "$STATE_DIR"
	chmod 0700 "$CONFIG_DIR"
	chmod 0755 "$STATE_DIR"

	install_service
	"$BIN" version
}

case "${1:-}" in
--uninstall | uninstall) uninstall ;;
"" | --install | install) install_agent ;;
*) die "неизвестный аргумент / unknown argument: $1" ;;
esac
