#!/bin/sh
# jobvault 설치: curl -fsSL https://raw.githubusercontent.com/jonnung/jobvault/main/install.sh | sh
# 뒤에 붙인 인자는 마지막에 jobvault 로 넘긴다(예: ... | sh -s -- --demo)
# 하는 일
#   1. git과 Node.js(22.18 이상)가 있는지 본다. 없으면 까는 법을 알려 주고 멈춘다
#   2. ~/jobvault 에 저장소를 받는다(JOBVAULT_DIR 로 바꿀 수 있다). 이미 있으면 새 판을 받는다
#   3. 어느 폴더에서든 jobvault 를 칠 수 있게 ~/.local/bin/jobvault 를 만든다
#   4. jobvault 를 켜고 화면을 연다
# 관리자 권한(sudo)은 쓰지 않고, 내 홈 폴더 밖에는 아무것도 쓰지 않는다.
set -eu

REPO="${JOBVAULT_REPO:-https://github.com/jonnung/jobvault.git}"
DIR="${JOBVAULT_DIR:-$HOME/jobvault}"
BIN="$HOME/.local/bin"

say() { printf 'jobvault  %s\n' "$1"; }
die() { printf 'jobvault  %s\n' "$1" >&2; exit 1; }

case "$(uname -s)" in
  Darwin) OS=mac ;;
  Linux) OS=linux ;;
  *) die "이 설치 스크립트는 macOS와 Linux용입니다. Windows는 README의 「Windows」를 봐 주세요." ;;
esac

command -v git >/dev/null 2>&1 || {
  [ "$OS" = mac ] && die "git이 없습니다. 터미널에서 xcode-select --install 을 친 뒤 다시 해 주세요."
  die "git이 없습니다. 배포판의 패키지 관리자로 git을 깔고 다시 해 주세요."
}

command -v node >/dev/null 2>&1 || die "Node.js가 없습니다. https://nodejs.org 에서 22.18 이상(LTS)을 깔고 다시 해 주세요."
NODE_OK=$(node -e 'const [a,b]=process.versions.node.split(".").map(Number);console.log(a>22||(a===22&&b>=18)?1:0)')
[ "$NODE_OK" = 1 ] || die "Node.js 22.18 이상이 필요합니다(지금 $(node -v)). https://nodejs.org 에서 새로 깔아 주세요."

if [ -d "$DIR/.git" ]; then
  say "이미 받아 둔 폴더가 있습니다: $DIR"
  say "새 판을 받습니다…"
  git -C "$DIR" pull --ff-only || die "새 판을 받지 못했습니다. $DIR 에서 git status 로 고친 파일을 확인해 주세요."
elif [ -e "$DIR" ]; then
  die "$DIR 가 이미 있는데 jobvault 폴더가 아닙니다. 다른 곳에 받으려면 JOBVAULT_DIR=다른/폴더 를 앞에 붙여 다시 해 주세요."
else
  say "$DIR 에 받습니다…"
  git clone --depth 50 "$REPO" "$DIR"
fi

mkdir -p "$BIN"
cat > "$BIN/jobvault" <<WRAP
#!/bin/sh
# install.sh 가 만든 바로가기. jobvault 폴더: $DIR
exec "$DIR/jobvault" "\$@"
WRAP
chmod +x "$BIN/jobvault"
say "jobvault 명령을 만들었습니다: $BIN/jobvault"

case ":$PATH:" in
  *":$BIN:"*) ;;
  *)
    RC="$HOME/.profile"
    case "${SHELL:-}" in */zsh) RC="$HOME/.zshrc" ;; */bash) RC="$HOME/.bashrc" ;; esac
    if ! grep -qs '# jobvault' "$RC"; then
      printf '\n# jobvault\nexport PATH="$HOME/.local/bin:$PATH"\n' >> "$RC"
      say "$RC 에 ~/.local/bin 을 PATH로 더했습니다. 새 터미널 창부터 jobvault 를 바로 칠 수 있습니다."
    fi
    ;;
esac

say "켭니다…"
exec "$DIR/jobvault" "$@"
