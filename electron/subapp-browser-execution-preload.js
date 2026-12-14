'use strict';

// Scoped port delivery and a trusted window button. No contextBridge, invoke, Node, file,
// compiler, Agent credentials, arbitrary IPC or localhost access is exposed.
const { ipcRenderer } = require('electron');

ipcRenderer.on('subapp-browser-theme', (_event, theme) => {
    document.documentElement.dataset.ailyHostTheme = theme;
});

let windowTitle;

ipcRenderer.on('subapp-browser-window-title', (_event, title, movable) => {
    if (title === null) {
        windowTitle?.remove();

        windowTitle = undefined;

        return;
    }

    if (!windowTitle) {
        windowTitle = document.createElement('header');
        windowTitle.id = 'aily-simulator-window-title';

        windowTitle.append(document.createElement('span'));

        if (movable) {
            const button = document.createElement('button');

            button.title = navigator.language.startsWith('zh') ? '收回到 Blockly' : 'Return to Blockly';

            button.setAttribute('aria-label', button.title);
            button.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H2v11h11V8M14 2 7 9m0-5v5h5"/></svg>';

            button.addEventListener('click', event => {
                if (event.isTrusted) ipcRenderer.send('subapp-return-to-canvas');
            });

            windowTitle.append(button);
        }

        document.body.prepend(windowTitle);
    }

    windowTitle.firstChild.textContent = title;
});

ipcRenderer.on('subapp-browser-execution-port', (event, data) => {
    if (data?.protocol !== 'aily-browser-execution-v1' || event.ports.length !== 1
        || !['host', 'connection'].includes(data.role)
        || !/^[a-f0-9-]{36}$/.test(data.executionId || '')) return;
    window.postMessage(data, location.origin, [event.ports[0]]);
});

// A separate finite Node-control transport; the View still has no invoke,
// controller lease, private owner context or arbitrary process-message API.
ipcRenderer.on('subapp-node-control-port', (event, data) => {
    if (data?.protocol !== 'aily-subapp-node-control-v1' || data.version !== 1 || data.role !== 'view'
        || event.ports.length !== 1 || !/^[a-f0-9-]{36}$/.test(data.runtimeId || '')
        || !/^[a-f0-9-]{36}$/.test(data.connectionId || '') || typeof data.packageName !== 'string'
        || typeof data.packageVersion !== 'string'
        || Object.keys(data).sort().join(',') !== ['protocol', 'version', 'role', 'runtimeId', 'connectionId', 'packageName', 'packageVersion'].sort().join(',')) return;
    window.postMessage(data, location.origin, [event.ports[0]]);
});
