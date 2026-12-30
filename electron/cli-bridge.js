/**
 * CLI Bridge - 本地回环命令接口
 *
 * 为外部 CLI(child/aily-blockly-cli)提供一个本地 HTTP 接口,
 * 让运行中的主程序能接收"打开/关闭/重载项目"等命令。
 *
 * 设计:
 * - 仅监听 127.0.0.1 的随机端口(回环,不对外暴露)。
 * - 启动时把 { pid, port, token } 写入发现文件
 *   ~/.aily-blockly/cli-bridge/<pid>.json,供 CLI 发现并鉴权。
 * - 当前项目由窗口导航更新，命令回包中的项目仅表示该命令的目标。
 * - 每个请求需携带 token,防止同机其它进程随意调用。
 * - dev 与打包环境通用(都写同一个发现文件)。
 *
 * 该模块是纯附加能力,不改变主程序既有行为。
 */
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const discovery = require('./cli-discovery-lifecycle');

const BRIDGE_VERSION = 1;

function getBridgeDir() {
  return path.join(os.homedir(), '.aily-blockly', 'cli-bridge');
}

function getDiscoveryFilePath(pid) {
  return path.join(getBridgeDir(), `${pid}.json`);
}

function safeWriteDiscoveryFile(filePath, data) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data), { mode: 0o600 });

    try {
      fs.chmodSync(filePath, 0o600);
    } catch (_) {
      /* 某些平台 chmod 可能失败,忽略 */
    }
    return true;
  } catch (e) {
    console.warn('[cli-bridge] 写发现文件失败:', e && e.message);
    return false;
  }
}

/**
 * 启动 CLI bridge。
 *
 * @param {object} deps
 * @param {(action: string, payload: object, signal: AbortSignal) => Promise<object>|object} deps.handleCommand
 *        处理 open/close/reload/refresh 等动作,返回 { ok, message, project? }。
 * @param {() => object} deps.getStatus 返回当前状态 { pid, project, serve }。
 * @param {() => void} [deps.quitApplication] 通过正常应用流程请求退出。
 * @param {object} [deps.logger]
 * @returns {{ close: () => void, updateProject: (project: string|null) => void, getPort: () => number|null }}
 */
function startCliBridge({ handleCommand, getStatus, quitApplication, logger = console }) {
  const token = crypto.randomBytes(16).toString('hex');
  const pid = process.pid;
  const discoveryFile = getDiscoveryFilePath(pid);
  const instanceId = crypto.randomUUID();
  let identity;
  let maintenance;
  let closed = false, published = false;
  let currentProject = getStatus?.()?.project || null;
  const quitCapability = quitApplication ? { applicationQuitVersion: 1 } : {};

  const writeDiscovery = (port) => {
    return safeWriteDiscoveryFile(discoveryFile, {
      version: BRIDGE_VERSION,
      nativeSaveReceiptVersion: 2,
      ...quitCapability,
      ...(getStatus?.()?.nativeSaveWriterVersion === 1 ? { nativeSaveWriterVersion: 1 } : {}),
      pid,
      port,
      token,
      instanceId,
      ...identity,
      project: currentProject,
      serve: !!(getStatus && getStatus().serve),
      updatedAt: Date.now(),
    });
  };

  // Only an incomplete HTTP body is proof that this particular transmission
  // never reached handleCommand. Socket loss after 'end' proves nothing.
  const incompleteBuilds = new Map();
  const server = http.createServer((req, res) => {
    const sendJson = (statusCode, obj) => {
      if (res.destroyed || res.writableEnded) return;

      const body = JSON.stringify(obj);

      res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
      });

      res.end(body);
    };

    // 健康检查(无需 token):用于 CLI 判断实例存活
    if (req.method === 'GET' && req.url === '/ping') {
      let status = {};

      try {
        status = (getStatus && getStatus()) || {};
      } catch (_) {
        /* ignore */
      }
      sendJson(200, { ok: true, pid, ...status, nativeSaveReceiptVersion: 2, ...quitCapability });
      return;
    }

    if (req.method !== 'POST' || req.url !== '/command') {
      sendJson(404, { ok: false, message: 'Not Found' });

      return;
    }

    const chunks = [];
    let size = 0;
    let aborted = false;
    let commandAbortController = null;

    const transfer = req.headers['x-aily-build-transfer'];
    const declared = Number(req.headers['content-length']);
    if (typeof transfer === 'string' && /^[a-f0-9]{64}$/.test(transfer)
      && Number.isSafeInteger(declared) && declared > 0 && declared <= 1024 * 1024) {
      req.once('aborted', () => {
        if (aborted || req.complete || size >= declared) return;
        aborted = true;
        if (incompleteBuilds.size >= 128) incompleteBuilds.delete(incompleteBuilds.keys().next().value);
        incompleteBuilds.set(transfer, Date.now() + 30000);
      });
    }
    req.on('data', (chunk) => {
      size += chunk.length;

      if (size > 1024 * 1024) {
        aborted = true;

        sendJson(413, { ok: false, message: 'Payload too large' });
        req.destroy();

        return;
      }

      chunks.push(chunk);
    });

    req.on('end', () => {
      if (aborted) return;

      let payload;

      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch (_) {
        sendJson(400, { ok: false, message: 'Invalid JSON body' });

        return;
      }

      if (!payload || payload.token !== token) {
        sendJson(401, { ok: false, message: 'Unauthorized (token mismatch)' });

        return;
      }

      const action = String(payload.action || '');

      if (!action) {
        sendJson(400, { ok: false, message: 'Missing action' });

        return;
      }

      if (action === 'status') {
        let status = {};

        try {
          status = (getStatus && getStatus()) || {};
        } catch (_) {
          /* ignore */
        }
        sendJson(200, { ok: true, ...status, ...quitCapability });
        return;
      }

      if (action === 'application-quit') {
        if (!quitApplication) {
          sendJson(400, { ok: false, code: 'APPLICATION_QUIT_UNSUPPORTED', message: 'Application quit is unavailable.' });
          return;
        }
        if (payload.confirm !== true || payload.targetPid !== pid || payload.instanceId !== instanceId) {
          sendJson(400, {
            ok: false,
            code: 'APPLICATION_QUIT_SCOPE_MISMATCH',
            message: 'Application quit requires confirmation for this exact host instance.',
          });
          return;
        }
        // Acknowledge the request before the native quit coordinator can close
        // this bridge. Save prompts and final exit remain under that coordinator.
        res.once('finish', () => setImmediate(() => {
          if (closed) return;
          try {
            quitApplication();
          } catch (error) {
            logger.error('[cli-bridge] 应用退出请求失败:', error);
          }
        }));
        sendJson(200, { ok: true, action, targetPid: pid, instanceId, state: 'accepted' });
        return;
      }

      commandAbortController = new AbortController();

      const abortDisconnectedCommand = () => {
        if (!res.writableEnded) {
          commandAbortController.abort(new Error('CLI bridge client disconnected.'));
        }
      };

      res.once('close', abortDisconnectedCommand);

      Promise.resolve()
        .then(() => handleCommand(action, payload, commandAbortController.signal))
        .then((result) => {
          const out = result || { ok: false, message: 'No result' };
          // Ordinary status lookup still runs first. Bind the one-shot proof
          // to this bridge, project, original request and unpredictable attempt.
          const nonce = req.headers['x-aily-build-observe'];
          const id = payload.params?.buildRequest?.requestId;
          if (action === 'blockly-live-operation' && payload.operation === 'project_build_status'
            && typeof nonce === 'string' && /^[a-f0-9-]{36}$/.test(nonce)
            && typeof id === 'string' && typeof payload.path === 'string') {
            const key = crypto.createHash('sha256').update(JSON.stringify([token, payload.path, id, nonce])).digest('hex');
            const expires = incompleteBuilds.get(key);
            incompleteBuilds.delete(key);
            if (expires > Date.now() && out.ok === true && out.buildReceipt?.version === 1
              && out.buildReceipt.requestId === id && out.buildReceipt.state === 'unknown' && !out.result) {
              sendJson(200, { ...out, incompleteBuildTransfer: nonce });
              return;
            }
          }
          sendJson(out.ok ? 200 : 400, out);
        })
        .catch((err) => {
          logger.error('[cli-bridge] 命令处理异常:', err);
          sendJson(500, { ok: false, message: err && err.message ? err.message : String(err) });
        })
        .finally(() => {
          res.removeListener('close', abortDisconnectedCommand);
        });
    });

    req.on('aborted', () => {
      aborted = true;

      commandAbortController?.abort(new Error('CLI bridge request was aborted.'));
    });

    req.on('error', () => {
      commandAbortController?.abort(new Error('CLI bridge request failed.'));

      if (!aborted) sendJson(400, { ok: false, message: 'Request error' });
    });
  });

  server.on('error', (e) => {
    logger.warn('[cli-bridge] 服务错误:', e && e.message);
  });

  server.listen(0, '127.0.0.1', async () => {
    const address = server.address();
    if (closed || !address) return;
    const { port } = address;
    maintenance = discovery.startDiscoveryFileMaintenance(discoveryFile, instanceId, logger);
    identity = await maintenance.ready;
    if (closed) return;
    published = writeDiscovery(port);
    if (!published) {
      maintenance.close();
      return;
    }
    logger.log(`[cli-bridge] 已启动,端口 ${port},发现文件 ${discoveryFile}`);
    maintenance.prune();
  });

  const cleanup = () => {
    if (!published) return;
    published = false;
    try {
      fs.unlinkSync(discoveryFile);
    } catch (_) {
      /* ignore */
    }
  };

  process.on('exit', cleanup);

  return {
    getInstanceId: () => instanceId,
    close: () => {
      closed = true;
      maintenance?.close();
      process.removeListener('exit', cleanup);
      cleanup();

      try {
        server.close();
      } catch (_) {
        /* ignore */
      }
    },
    updateProject: (project) => {
      const nextProject = project || null;

      if (nextProject === currentProject) return;

      currentProject = nextProject;

      const addr = server.address();
      if (addr && identity && !closed) published = writeDiscovery(addr.port) || published;
    },
    getPort: () => {
      if (!published || closed) return null;

      const addr = server.address();

      return addr ? addr.port : null;
    },
  };
}

module.exports = { startCliBridge, getBridgeDir };
