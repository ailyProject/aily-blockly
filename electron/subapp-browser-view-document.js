'use strict';

const { EventEmitter } = require('node:events');

const fault = message => new Error(message);

/** Geometry is expressed in the owning renderer's CSS viewport. The adapter
 * converts it to Electron DIP bounds and never accepts a window id or URL. */
function viewBounds(input, parentWindow, parent) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).sort().join(',') !== 'height,width,x,y'
        || !['x', 'y', 'width', 'height'].every(key => Number.isSafeInteger(input[key]))
        || input.x < 0 || input.y < 0 || input.width < 1 || input.height < 1
        || ['x', 'y', 'width', 'height'].some(key => input[key] > 16384)) {
        throw fault('Embedded View bounds must be a bounded viewport rectangle');
    }
    const zoom = typeof parent.getZoomFactor === 'function' ? parent.getZoomFactor() : 1;
    if (!Number.isFinite(zoom) || zoom <= 0 || zoom > 5) throw fault('Embedded View zoom is unavailable');
    const available = parentWindow.getContentBounds();
    const left = Math.floor(input.x * zoom), top = Math.floor(input.y * zoom);
    const right = Math.ceil((input.x + input.width) * zoom), bottom = Math.ceil((input.y + input.height) * zoom);
    if (right > available.width || bottom > available.height) throw fault('Embedded View bounds exceed its owner viewport');
    return { x: left, y: top, width: right - left, height: bottom - top };
}

/** A presentation-only document. Ownership, RPC and cleanup acknowledgements
 * remain in the execution Host. Parent loss physically retires this View but
 * supplies no Runtime or Node business cleanup acknowledgement. */
function createEmbeddedViewDocument({ BrowserWindow, WebContentsView, parent, webPreferences, bounds, visible = true,
    windowOptions }) {
    if (!parent || parent.isDestroyed() || typeof BrowserWindow?.fromWebContents !== 'function') {
        throw fault('Embedded View requires its current owner document');
    }
    const parentWindow = BrowserWindow.fromWebContents(parent);
    if (!parentWindow || parentWindow.isDestroyed() || parentWindow.webContents !== parent
        || !parentWindow.contentView?.addChildView || !parentWindow.contentView?.removeChildView) {
        throw fault('Embedded View requires the owning Main window');
    }
    if (typeof visible !== 'boolean') throw fault('Embedded View visibility must be boolean');

    const initialBounds = windowOptions ? null : viewBounds(bounds, parentWindow, parent);
    // Lazy Electron access keeps the default BrowserWindow path independent of
    // this optional presentation. Tests may inject the real View constructor.
    const Constructor = WebContentsView || require('electron').WebContentsView;
    const view = new Constructor({ webPreferences });
    const contents = view.webContents, events = new EventEmitter();
    let container, standalone, title = '', closed = false, closing = null, desiredVisible = visible;

    const currentParent = () => {
        if (parent.isDestroyed() || parentWindow.isDestroyed() || BrowserWindow.fromWebContents(parent) !== parentWindow) {
            throw fault('Embedded View owner document ended');
        }
    };
    const removeParentListeners = () => {
        parent.removeListener('destroyed', parentEnded);
        parent.removeListener('render-process-gone', parentEnded);
        parent.removeListener('did-start-navigation', parentNavigated);
    };
    const detach = () => {
        if (container && !container.isDestroyed()) container.contentView.removeChildView(view);

        container = undefined;
    };

    const attach = (target, rect, show) => {
        if (target !== container) {
            view.setVisible(false);
            detach();
            target.contentView.addChildView(view);

            container = target;
        }

        view.setBounds(rect);
        view.setVisible(show);
    };

    const closeContainer = () => {
        const previous = standalone;

        standalone = undefined;

        if (previous && !previous.isDestroyed()) previous.destroy();
    };

    const sizeToWindow = () => {
        const { width, height } = standalone.getContentBounds();

        attach(standalone, { x: 0, y: 0, width, height }, true);
    };

    const openWindow = () => {
        if (!standalone) {
            const { BaseWindow } = require('electron');
            const win = standalone = new BaseWindow({ ...windowOptions(), title, show: false });

            win.on('resize', sizeToWindow);
            win.on('close', event => events.emit('close', event));

            win.once('closed', () => {
                if (standalone === win) parentEnded();
            });

            sizeToWindow();
            contents.send('subapp-browser-window-title', title, true);
        }

        if (standalone.isMinimized()) standalone.restore();

        standalone.show();
    };

    const ended = () => {
        if (closed) return;
        closed = true; removeParentListeners();

        try { detach(); closeContainer(); } finally { events.emit('closed'); }
    };
    const document = {
        webContents: contents,
        get presentation() { return container === parentWindow ? 'embedded' : 'window'; },
        loadURL: url => contents.loadURL(url),
        isDestroyed: () => contents.isDestroyed(),
        on: (event, listener) => { events.on(event, listener); return document; },
        once: (event, listener) => { events.once(event, listener); return document; },
        show() {
            currentParent();

            if (windowOptions) openWindow();
            else view.setVisible(desiredVisible);
        },
        focus() { standalone.focus(); contents.focus(); },
        setTitle(value) {
            title = value;

            if (standalone) {
                standalone.setTitle(value);
                contents.send('subapp-browser-window-title', value, true);
            }
        },
        embed(geometry) {
            document.update(geometry);

            if (standalone) {
                contents.send('subapp-browser-window-title', null);
                closeContainer();
                parentWindow.focus();
            }

            if (desiredVisible) contents.focus();
        },
        update({ bounds: nextBounds, visible: nextVisible }) {
            currentParent();
            if (contents.isDestroyed()) throw fault('Embedded View document ended');
            if (typeof nextVisible !== 'boolean') throw fault('Embedded View visibility must be boolean');
            const next = viewBounds(nextBounds, parentWindow, parent);

            desiredVisible = nextVisible;

            attach(parentWindow, next, nextVisible);
        },
        async destroy() {
            if (contents.isDestroyed()) { ended(); return; }
            if (closing) return closing;
            closing = new Promise((resolve, reject) => {
                const done = () => resolve();
                contents.once('destroyed', done);

                try { view.setVisible(false); detach(); closeContainer(); contents.close({ waitForBeforeUnload: false }); }
                catch (error) { contents.removeListener('destroyed', done); reject(error); }
            });
            try { await closing; }
            finally { if (!contents.isDestroyed()) closing = null; }
        },
    };
    function parentEnded() { void document.destroy().catch(() => {}); }
    function parentNavigated(_event, _url, inPlace, mainFrame) { if (mainFrame && !inPlace) parentEnded(); }
    contents.once('destroyed', ended);
    parent.once('destroyed', parentEnded);
    parent.once('render-process-gone', parentEnded);
    parent.on('did-start-navigation', parentNavigated);
    try {
        if (initialBounds) attach(parentWindow, initialBounds, false);

        else {
            view.setVisible(false);

            const { width, height } = windowOptions();

            view.setBounds({ x: 0, y: 0, width, height });
            contents.on('page-title-updated', (event, value) => events.emit('page-title-updated', event, value));
        }
    } catch (error) { void document.destroy().catch(() => {}); throw error; }
    return document;
}

module.exports = { createEmbeddedViewDocument };
