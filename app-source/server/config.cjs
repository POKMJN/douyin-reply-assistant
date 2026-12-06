'use strict';

const fs = require('node:fs');
const path = require('node:path');

const VALID_DRIVER_MODES = new Set(['headed', 'xvfb', 'headless']);

function parseCliArgs(argv = process.argv.slice(2)) {
  const parsed = { configPath: '', dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg === '--dry-run' || arg === '--check') {
      parsed.dryRun = true;
    } else if (arg === '--config' && i + 1 < argv.length) {
      parsed.configPath = String(argv[i + 1] || '');
      i += 1;
    } else if (arg.startsWith('--config=')) {
      parsed.configPath = arg.slice('--config='.length);
    }
  }
  return parsed;
}

function normalizeDriverMode(raw) {
  const mode = String(raw || 'headed').trim().toLowerCase();
  return VALID_DRIVER_MODES.has(mode) ? mode : 'headed';
}

function loadConfig({ argv = process.argv.slice(2), env = process.env, rootDir = path.resolve(__dirname, '..'), overrides = {} } = {}) {
  const cli = parseCliArgs(argv);
  const defaultConfigPath = path.join(rootDir, 'server', 'config.json');
  const requestedConfig = overrides.configPath || cli.configPath || '';
  const configPath = requestedConfig ? path.resolve(requestedConfig) : defaultConfigPath;

  let fileCfg = {};
  if (fs.existsSync(configPath)) {
    const rawText = fs.readFileSync(configPath, 'utf8').trim();
    if (rawText) {
      fileCfg = JSON.parse(rawText);
    }
  } else if (requestedConfig) {
    throw new Error(`指定的配置文件不存在: ${configPath}`);
  }

  const dataDirRaw = overrides.dataDir ?? env.DOUYIN_DATA_DIR ?? fileCfg.dataDir ?? path.join(rootDir, 'server-data');
  const host = String(overrides.host ?? env.DOUYIN_PANEL_HOST ?? fileCfg.host ?? '127.0.0.1').trim() || '127.0.0.1';
  const portRaw = overrides.port ?? env.DOUYIN_PANEL_PORT ?? fileCfg.port ?? 3847;
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`无效监听端口 DOUYIN_PANEL_PORT=${portRaw}`);
  }

  const driverMode = normalizeDriverMode(overrides.driverMode ?? env.DOUYIN_DRIVER_MODE ?? fileCfg.driverMode ?? 'headed');
  const driverOffline = Boolean(
    overrides.driverOffline !== undefined
      ? overrides.driverOffline
      : (env.DOUYIN_DRIVER_OFFLINE === '1' || env.DOUYIN_DRIVER_OFFLINE === 'true' || fileCfg.driverOffline === true)
  );

  const monthlyBudgetRaw = overrides.monthlyBudgetUsd ?? env.DOUYIN_MONTHLY_BUDGET_USD ?? fileCfg.monthlyBudgetUsd ?? 5;
  const monthlyBudgetUsd = Math.max(0.01, Number(monthlyBudgetRaw) || 5);

  return {
    rootDir: path.resolve(rootDir),
    configPath: fs.existsSync(configPath) ? configPath : '',
    dryRun: Boolean(overrides.dryRun ?? cli.dryRun),
    dataDir: path.resolve(dataDirRaw),
    host,
    port,
    driverMode,
    driverOffline,
    webhookUrl: String(overrides.webhookUrl ?? env.DOUYIN_WEBHOOK_URL ?? fileCfg.webhookUrl ?? '').trim(),
    adminPassword: String(overrides.adminPassword ?? env.DOUYIN_ADMIN_PASSWORD ?? ''),
    adminPasswordHash: String(overrides.adminPasswordHash ?? env.DOUYIN_ADMIN_PASSWORD_HASH ?? fileCfg.adminPasswordHash ?? '').trim(),
    adminToken: String(overrides.adminToken ?? env.DOUYIN_ADMIN_TOKEN ?? fileCfg.adminToken ?? '').trim(),
    sessionSecret: String(overrides.sessionSecret ?? env.DOUYIN_SESSION_SECRET ?? fileCfg.sessionSecret ?? '').trim(),
    monthlyBudgetUsd,
  };
}

module.exports = { loadConfig, parseCliArgs, normalizeDriverMode };
