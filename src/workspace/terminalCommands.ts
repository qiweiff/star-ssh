export const ENVIRONMENT_RELOAD_COMMAND =
  '__star_ssh_reload_env(){ [ -r /etc/environment ] && set -a && . /etc/environment && set +a; [ -r /etc/profile ] && . /etc/profile; for f in /etc/profile.d/*.sh; do [ -r "$f" ] && . "$f"; done; [ -r ~/.profile ] && . ~/.profile; [ -n "${BASH_VERSION:-}" ] && { [ -r ~/.bash_profile ] && . ~/.bash_profile; [ -r ~/.bashrc ] && . ~/.bashrc; }; [ -n "${ZSH_VERSION:-}" ] && { [ -r ~/.zshenv ] && . ~/.zshenv; [ -r ~/.zshrc ] && . ~/.zshrc; }; }; __star_ssh_reload_env; unset -f __star_ssh_reload_env\r';
export const TMUX_INSTALL_COMMAND = `sh -lc '
set -u
echo "[star-ssh] checking tmux..."
if command -v tmux >/dev/null 2>&1; then
  tmux -V
  echo "[star-ssh] tmux already installed"
  exit 0
fi
SUDO=""
if [ "$(id -u)" != "0" ]; then
  if command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
  else
    echo "[star-ssh] root or sudo is required to install tmux" >&2
    exit 1
  fi
fi
echo "[star-ssh] installing tmux..."
if command -v apt-get >/dev/null 2>&1; then
  $SUDO sh -c "DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y tmux"
elif command -v dnf >/dev/null 2>&1; then
  $SUDO dnf install -y tmux
elif command -v yum >/dev/null 2>&1; then
  $SUDO yum install -y tmux
elif command -v apk >/dev/null 2>&1; then
  $SUDO apk add --no-cache tmux
elif command -v pacman >/dev/null 2>&1; then
  $SUDO pacman -Sy --noconfirm tmux
elif command -v zypper >/dev/null 2>&1; then
  $SUDO zypper --non-interactive install tmux
else
  echo "[star-ssh] no supported package manager found" >&2
  exit 1
fi
echo "[star-ssh] installed version:"
tmux -V
'\r`;
export function tmuxCreateSessionCommand(session: string) {
  const escaped = shellSingleQuote(session);
  return `export LANG="\${LANG:-C.UTF-8}" LC_ALL="\${LC_ALL:-C.UTF-8}" LC_CTYPE="\${LC_CTYPE:-C.UTF-8}"
name=${escaped}
echo "[star-ssh] creating tmux session: $name"
if tmux -u has-session -t "$name" 2>/dev/null; then
  echo "[star-ssh] session already exists"
else
  tmux -u new-session -d -s "$name" "\${SHELL:-/bin/sh}"
  echo "[star-ssh] created"
fi
echo "[star-ssh] sessions:"
tmux -u list-sessions 2>/dev/null || true
\r`;
}
export function shellSingleQuote(value: string) {
  return `'${value.replace(/'/g, `'\"'\"'`)}'`;
}

export function terminalPathArguments(paths: readonly string[]) {
  // Shell quoting protects punctuation, but the PTY can act on raw control bytes.
  if (paths.some((path) => /[\x00-\x1f\x7f-\x9f]/.test(path))) return null;
  return paths.map(shellSingleQuote).join(" ");
}
