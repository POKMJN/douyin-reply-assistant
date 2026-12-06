#!/usr/bin/env bash
# 双目录软链回滚脚本（对应设计 §6.3，调用 server/release-manager.cjs rollback 切回上一版）
set -euo pipefail

BASE_DIR="${DOUYIN_BASE_DIR:-/opt/douyin-assistant}"
SERVICE_NAME="${DOUYIN_SERVICE_NAME:-douyin-assistant}"
PANEL_HOST="${DOUYIN_PANEL_HOST:-127.0.0.1}"
PANEL_PORT="${DOUYIN_PANEL_PORT:-3847}"
TARGET_VERSION="${1:-}"

CURRENT_LINK="${BASE_DIR}/current"
HEALTH_URL="http://${PANEL_HOST}:${PANEL_PORT}/api/health"

MANAGER_SCRIPT="${CURRENT_LINK}/server/release-manager.cjs"
if [[ ! -f "${MANAGER_SCRIPT}" ]]; then
  MANAGER_SCRIPT="$(find "${BASE_DIR}/releases" -maxdepth 3 -path '*/server/release-manager.cjs' | head -n 1 || true)"
fi
if [[ -z "${MANAGER_SCRIPT}" || ! -f "${MANAGER_SCRIPT}" ]]; then
  echo "[rollback] 错误: 未找到 server/release-manager.cjs" >&2
  exit 1
fi

echo "[rollback] 1/3 切回上一版本软链（调用 server/release-manager.cjs rollback）"
if [[ -n "${TARGET_VERSION}" ]]; then
  node "${MANAGER_SCRIPT}" rollback --base "${BASE_DIR}" --version "${TARGET_VERSION}"
else
  node "${MANAGER_SCRIPT}" rollback --base "${BASE_DIR}"
fi

echo "[rollback] 2/3 重启 systemd 服务 ${SERVICE_NAME}"
systemctl restart "${SERVICE_NAME}"

echo "[rollback] 3/3 执行 30 秒健康探活 (${HEALTH_URL})"
for i in $(seq 1 30); do
  if curl -fsS --max-time 2 "${HEALTH_URL}" | grep -q '"ok":true'; then
    echo "[rollback] 回滚后健康探活通过（第 ${i} 秒）"
    exit 0
  fi
  sleep 1
done

echo "[rollback] 错误: 回滚后 30 秒健康探活仍失败" >&2
exit 1
