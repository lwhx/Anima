#!/usr/bin/env bash
set -euo pipefail

REPO="lwhx/Anima"
INSTALL_DIR="${ANIMA_INSTALL_DIR:-$HOME/.local/bin}"
VERSION="${ANIMA_VERSION:-}"

build_from_source() {
  local source_dir="$1"
  local -a clone_args=(--depth 1)
  if [ -n "${VERSION}" ]; then
    clone_args+=(--branch "${VERSION}")
  fi
  git clone "${clone_args[@]}" "https://github.com/${REPO}.git" "${source_dir}/Anima"
  cargo build --release --locked --manifest-path "${source_dir}/Anima/daemon/Cargo.toml" --target-dir "${source_dir}/target"
  mkdir -p "${INSTALL_DIR}"
  install -m 755 "${source_dir}/target/release/anima" "${INSTALL_DIR}/anima"
}

OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"

case "${OS}:${ARCH}" in
  darwin:arm64|darwin:aarch64) TARGET="anima-macos-arm64" ;;
  darwin:x86_64)               TARGET="anima-macos-x64" ;;
  linux:x86_64)                TARGET="anima-linux-x64" ;;
  linux:aarch64|linux:arm64)   TARGET="anima-linux-arm64" ;;
  *)
    echo "No prebuilt release binary for ${OS}/${ARCH}."
    echo "Attempting source build via cargo..."
    TMP_SRC="$(mktemp -d)"
    trap 'rm -rf "${TMP_DIR:-}" "${TMP_SRC}"' EXIT
    build_from_source "${TMP_SRC}"
    "${INSTALL_DIR}/anima" --version
    exit 0
    ;;
esac

mkdir -p "${INSTALL_DIR}"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

if [ -n "${VERSION}" ]; then
  BASE_URL="https://github.com/${REPO}/releases/download/${VERSION}"
else
  TAG="$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" 2>/dev/null | grep -oE '"tag_name":\s*"[^"]+"' | head -n1 | cut -d'"' -f4 || true)"
  if [ -n "${TAG}" ]; then
    BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
  else
    BASE_URL="https://github.com/${REPO}/releases/latest/download"
  fi
fi

ARCHIVE_NAME="${TARGET}.tar.gz"
URL="${BASE_URL}/${ARCHIVE_NAME}"
SUMS_URL="${BASE_URL}/SHA256SUMS.txt"

echo "Downloading ${URL}..."
if curl -fsSL "${URL}" -o "${TMP_DIR}/${ARCHIVE_NAME}"; then
  if curl -fsSL "${SUMS_URL}" -o "${TMP_DIR}/SHA256SUMS.txt" 2>/dev/null; then
    EXPECTED="$(grep " ${ARCHIVE_NAME}\$" "${TMP_DIR}/SHA256SUMS.txt" | awk '{print $1}' | head -n1 || true)"
    if [ -n "${EXPECTED}" ]; then
      if command -v sha256sum >/dev/null 2>&1; then
        ACTUAL="$(sha256sum "${TMP_DIR}/${ARCHIVE_NAME}" | awk '{print $1}')"
      elif command -v shasum >/dev/null 2>&1; then
        ACTUAL="$(shasum -a 256 "${TMP_DIR}/${ARCHIVE_NAME}" | awk '{print $1}')"
      else
        ACTUAL=""
      fi
      if [ -n "${ACTUAL}" ] && [ "${EXPECTED}" != "${ACTUAL}" ]; then
        echo "Checksum mismatch for ${ARCHIVE_NAME}: expected ${EXPECTED}, got ${ACTUAL}" >&2
        exit 1
      fi
      echo "Verified SHA256 checksum."
    fi
  fi

  tar -xzf "${TMP_DIR}/${ARCHIVE_NAME}" -C "${TMP_DIR}"
  install -m 755 "${TMP_DIR}/anima" "${INSTALL_DIR}/anima"
else
  echo "Prebuilt release download failed; falling back to source build..."
  build_from_source "${TMP_DIR}"
fi

echo ""
echo "Installed Anima to ${INSTALL_DIR}/anima"
"${INSTALL_DIR}/anima" --version
echo ""
echo "Next steps:"
echo "  1. Ensure ${INSTALL_DIR} is in your PATH:"
echo "       export PATH=\"${INSTALL_DIR}:\$PATH\""
echo "  2. Initialize workspace & start daemon:"
echo "       anima init --root /path/to/your/workspace"
echo "       anima start            # or: anima service install --root /path/to/your/workspace"
echo "     Upgrading? Keep existing configuration; run anima restart and reload the updated extension."
echo "  3. Download ready-to-load browser extension packages:"
echo "       Chrome / Edge / Brave : ${BASE_URL}/anima-bridge-chrome.zip"
echo "       Firefox (121+ MV3)    : ${BASE_URL}/anima-bridge-firefox.xpi"
echo "     Chrome: unzip -> chrome://extensions/ -> Developer mode -> Load unpacked."
echo "     Firefox: about:debugging#/runtime/this-firefox -> Load Temporary Add-on -> select .xpi."
