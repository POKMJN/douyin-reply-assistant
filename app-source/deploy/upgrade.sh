#!/usr/bin/env bash
# 双目录软链升级脚本（对应设计 §6.3，核心目录切换与回滚委托 server/release-manager.cjs 执行）
set -euo pipefail

BASE_DIR="${DOUYIN_BASE_DIR:-/opt/douyin-assistant}"
DATA_DIR="${DOUYIN_DATA_DIR:-/var/lib/douyin-assistant}"
SERVICE_NAME="${DOUYIN_SERVICE_NAME:-douyin-assistant}"
PANEL_HOST="${DOUYIN_PANEL_HOST:-127.0.0.1}"
PANEL_PORT="${DOUYIN_PANEL_PORT:-3847}"
CONFIG_PATH="${DOUYIN_CONFIG_PATH:-/etc/douyin-assistant/config.json}"

VERSION="${1:-}"
ARCHIVE_PATH="${2:-}"

if [[ -z "${VERSION}" || -z "${ARCHIVE_PATH}" ]]; then
  echo "用法: $0 <version(如 v1.2.0)> <release_archive.tar.gz_or_dir>" >&2
  exit 2
fi

if [[ "${VERSION}" == *"/"* || "${VERSION}" == ".." ]]; then
  echo "错误: 非法版本号 ${VERSION}" >&2
  exit 2
fi

RELEASE_DIR="${BASE_DIR}/releases/${VERSION}"
SHARED_DIR="${BASE_DIR}/shared"
CURRENT_LINK="${BASE_DIR}/current"
HEALTH_URL="http://${PANEL_HOST}:${PANEL_PORT}/api/health"

echo "[upgrade] 1/7 准备发布目录 ${RELEASE_DIR}"
mkdir -p "${BASE_DIR}/releases" "${SHARED_DIR}" "${BASE_DIR}/snapshots"
if [[ -e "${RELEASE_DIR}" ]]; then
  echo "[upgrade] 错误: 目标版本目录已存在: ${RELEASE_DIR}" >&2
  exit 1
fi

mkdir -p "${RELEASE_DIR}"
if [[ -d "${ARCHIVE_PATH}" ]]; then
  cp -a "${ARCHIVE_PATH}/." "${RELEASE_DIR}/"
elif [[ -f "${ARCHIVE_PATH}" ]]; then
  tar -xzf "${ARCHIVE_PATH}" -C "${RELEASE_DIR}"
else
  echo "[upgrade] 错误: 找不到发布包或目录: ${ARCHIVE_PATH}" >&2
  rm -rf "${RELEASE_DIR}"
  exit 1
fi

echo "[upgrade] 2/7 链接共享目录 shared/vendor"
if [[ -d "${SHARED_DIR}/vendor" && ! -e "${RELEASE_DIR}/vendor" ]]; then
  ln -sfn "${SHARED_DIR}/vendor" "${RELEASE_DIR}/vendor"
fi

echo "[upgrade] 3/7 切换前静态与核心校验（check-models + 核心单测 + 配置干跑）"
export TZ=Asia/Shanghai
run_pre_switch_gate() {
  cd "${RELEASE_DIR}" || return 1
  node tools/check-models.cjs || return 1
  node --test \
    tests/01-turn-machine.test.cjs \
    tests/03-quality-gates.test.cjs \
    tests/26-browser-driver.test.cjs \
    tests/27-memory-dir.test.cjs \
    tests/28-global-budget.test.cjs \
    tests/29-daemon-e2e.test.cjs \
    tests/30-auth-security.test.cjs \
    tests/31-risk-closed-loop.test.cjs \
    tests/32-release-manager.test.cjs \
    tests/33-web-bridge-contract.test.cjs \
    tests/34-migrate-server-data.test.cjs \
    tests/35-draft-mode-proof.test.cjs \
    tests/36-retry-storm.test.cjs \
    tests/37-noise-filter.test.cjs \
    tests/38-upgrade-gate.test.cjs || return 1
  if [[ -f "${CONFIG_PATH}" ]]; then
    node server/daemon.cjs --dry-run --config "${CONFIG_PATH}" >/dev/null || return 1
  else
    node server/daemon.cjs --dry-run >/dev/null || return 1
  fi
}
set +e
run_pre_switch_gate
GATE_RC=$?
set -e
if [[ "${GATE_RC}" -ne 0 ]]; then
  echo "[upgrade] 错误: 切换前校验失败（exit=${GATE_RC}），已中止升级（current 软链未改动）" >&2
  exit 1
fi

echo "[upgrade] 4/7 执行切换前账号数据快照 & 5/7 原子切换 current -> ${VERSION}（调用 server/release-manager.cjs）"
node "${RELEASE_DIR}/server/release-manager.cjs" switch \
  --base "${BASE_DIR}" \
  --version "${VERSION}" \
  --data-dir "${DATA_DIR}" \
  --snapshots-dir "${BASE_DIR}/snapshots" >/dev/null

echo "[upgrade] 6/7 重启 systemd 服务 ${SERVICE_NAME}"
systemctl restart "${SERVICE_NAME}"

echo "[upgrade] 7/7 执行 30 秒健康探活 (${HEALTH_URL})"
PROBE_OK=0
for i in $(seq 1 30); do
  if curl -fsS --max-time 2 "${HEALTH_URL}" | grep -q '"ok":true'; then
    PROBE_OK=1
    echo "[upgrade] 健康探活通过（第 ${i} 秒）"
    break
  fi
  sleep 1
done

if [[ "${PROBE_OK}" -ne 1 ]]; then
  echo "[upgrade] 错误: 30 秒健康探活失败，开始自动回滚上一版本" >&2
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if [[ -x "${SCRIPT_DIR}/rollback.sh" ]]; then
    bash "${SCRIPT_DIR}/rollback.sh" || true
  else
    node "${CURRENT_LINK}/server/release-manager.cjs" rollback --base "${BASE_DIR}" >/dev/null || true
    systemctl restart "${SERVICE_NAME}" || true
  fi
  exit 1
fi

echo "[upgrade] 升级完成: current -> ${VERSION}"
