const fs = require("fs");
const { updateConfigFile } = require("../config-persistence");

function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function readConfig(configPath) {
  if (!fs.existsSync(configPath)) {
    return {};
  }

  const content = fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, "");
  const config = JSON.parse(content);
  return isRecord(config) ? config : {};
}

function shouldRefreshToolForAppVersion(configPath, toolKey, appVersion, options = {}) {
  const version = String(appVersion || "").trim();
  if (options.refreshEnabled === false || !configPath || !toolKey || !version) return false;
  // 旧 installed 字段只表示应用曾启动过，不能推定被云模式跳过的工具已经更新。
  try {
    return readConfig(configPath).toolVersions?.[toolKey] !== version;
  } catch (error) {
    // 配置损坏不能阻止已有工具启动；暂缓自动刷新，且不覆盖原配置。
    console.warn(`${toolKey} refresh marker could not be read:`, error);
    return false;
  }
}

function markToolRefreshedForAppVersion(configPath, toolKey, appVersion) {
  const version = String(appVersion || "").trim();
  if (!configPath || !toolKey || !version) {
    throw new Error("Config path, tool key and application version are required for the tool refresh marker");
  }

  let updated = false;
  updateConfigFile(configPath, config => {
    if (config?.toolVersions?.[toolKey] === version) return config;
    updated = true;
    return { ...config, toolVersions: { ...config?.toolVersions, [toolKey]: version } };
  });
  return updated;
}

module.exports = {
  markToolRefreshedForAppVersion,
  shouldRefreshToolForAppVersion,
};
