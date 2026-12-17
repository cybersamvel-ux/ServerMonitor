#!/bin/sh
# ServerMonitor agent (smagent) installer.
#
#   curl -fsSL https://github.com/<owner>/<repo>/releases/latest/download/install.sh | sudo sh
#   curl -fsSL .../install.sh | sudo sh -s -- --uninstall
#
# Env:
#   SMAGENT_REPO     GitHub repo "owner/name" (default: cybersamvel-ux/ServerMonitor)
#   SMAGENT_VERSION  release tag, e.g. agent-v0.1.0 or 0.1.0 (default: latest release)
#
# Progress goes to stderr; the last line on stdout is the JSON of `smagent version`.
set -eu

REPO="${SMAGENT_REPO:-cybersamvel-ux/ServerMonitor}"
VERSION="${SMAGENT_VERSION:-}"
BIN=/usr/local/bin/smagent
UNIT=/etc/systemd/system/smagent.service
CONFIG_DIR=/etc/smagent
STATE_DIR=/var/lib/smagent

log() { printf '%s\n' "smagent-install: $*" >&2; }
die() {
	log "ошибка: $*"
	printf '{"ok":false,"error":"%s","code":"%s"}\n' "$(printf '%s' "$*" | sed 's/\\/\\\\/g; s/"/\\"/g')" "${DIE_CODE:-FAILED}"
	exit 1
}

has_systemd() {
	[ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1
}

require_root() {
	if [ "$(id -u)" -ne 0 ]; then
		DIE_CODE=NOT_ROOT die "нужны права root (запустите через sudo)"
	fi
}

uninstall() {
	require_root
	if has_systemd; then
		systemctl stop smagent >/dev/null 2>&1 || true
		systemctl disable smagent >/dev/null 2>&1 || true
	fi
	rm -f "$UNIT"
	if has_systemd; then
		systemctl daemon-reload >/dev/null 2>&1 || true
	fi
	rm -f "$BIN"
	rm -rf "$CONFIG_DIR" "$STATE_DIR"
	log "smagent удалён"
	printf '%s\n' '{"ok":true,"data":{"uninstalled":true}}'
}

detect_arch() {
	case "$(uname -m)" in
	x86_64 | amd64) echo amd64 ;;
	aarch64 | arm64) echo arm64 ;;
	*) return 1 ;;
	esac
}

download() { # url dest
	if command -v curl >/dev/null 2>&1; then
		curl -fsSL --retry 3 --connect-timeout 15 -o "$2" "$1"
	elif command -v wget >/dev/null 2>&1; then
		wget -q -T 30 -t 3 -O "$2" "$1"
	else
		die "нужен curl или wget"
	fi
}

install_agent() {
	require_root
	[ "$(uname -s)" = "Linux" ] || die "поддерживается только Linux"
	ARCH="$(detect_arch)" || die "неподдерживаемая архитектура: $(uname -m) (нужна x86_64 или aarch64)"

	if [ -n "$VERSION" ]; then
		case "$VERSION" in
		agent-v*) TAG="$VERSION" ;;
		v*) TAG="agent-$VERSION" ;;
		*) TAG="agent-v$VERSION" ;;
		esac
		URL="https://github.com/$REPO/releases/download/$TAG/smagent-linux-$ARCH"
	else
		URL="https://github.com/$REPO/releases/latest/download/smagent-linux-$ARCH"
	fi

	TMP="$(mktemp "${TMPDIR:-/tmp}/smagent.XXXXXX")" || die "не удалось создать временный файл"
	trap 'rm -f "$TMP"' EXIT INT TERM

	log "скачиваю $URL"
	download "$URL" "$TMP" || die "не удалось скачать $URL"
	chmod 0755 "$TMP"

	OUT="$("$TMP" version 2>/dev/null)" || die "скачанный бинарник не запускается"
	case "$OUT" in
	*'"ok":true'*) ;;
	*) die "скачанный бинарник вернул неожиданный ответ" ;;
	esac

	# Replace atomically (works while the old binary is running).
	cp "$TMP" "$BIN.new" || die "не удалось записать $BIN.new"
	chmod 0755 "$BIN.new"
	mv -f "$BIN.new" "$BIN" || die "не удалось установить $BIN"
	log "установлен $BIN"

	mkdir -p "$CONFIG_DIR" "$STATE_DIR"
	chmod 0700 "$CONFIG_DIR"
	chmod 0755 "$STATE_DIR"

	if has_systemd; then
		cat >"$UNIT" <<'EOF'
[Unit]
Description=ServerMonitor agent (smagent)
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
EOF
		chmod 0644 "$UNIT"
		systemctl daemon-reload || die "systemctl daemon-reload завершился с ошибкой"
		if systemctl is-active --quiet smagent; then
			systemctl restart smagent || die "не удалось перезапустить smagent.service"
		fi
		systemctl enable --now smagent >/dev/null 2>&1 || die "не удалось включить smagent.service"
		log "сервис smagent.service включён и запущен"
	else
		log "systemd не найден: демон (алерты, push) не запущен; команды агента работают"
	fi

	"$BIN" version
}

case "${1:-}" in
--uninstall | uninstall) uninstall ;;
"" | --install | install) install_agent ;;
*) die "неизвестный аргумент: $1 (ожидается --uninstall)" ;;
esac
