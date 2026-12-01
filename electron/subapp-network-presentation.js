'use strict';

// A workspace can grant an endpoint to its own independently presented tool.
// Only Main's window creation path can register this relationship.
class NetworkPresentations {
    constructor() { this.byTool = new Map(); }

    register({ sender, workspace, window, route, url }) {
        const match = /^\/child-tool\/([a-zA-Z0-9_-]+)$/.exec(route);
        if (sender !== workspace || !match) return;
        const toolId = match[1], child = window.webContents;
        const record = { workspace, child, url };
        this.byTool.set(toolId, record);
        const forget = () => {
            if (this.byTool.get(toolId) === record) this.byTool.delete(toolId);
        };
        window.once('closed', forget);
        child.once('destroyed', forget);
    }

    resolve({ authority, session, hasOwner, broker, requireCurrentController }) {
        requireCurrentController();
        const { senderId, streamId, toolId } = authority;
        const lookup = ownerId => broker.resolveNetworkOwner({ runtimeId: streamId, toolId, ownerId });
        const embedded = lookup(senderId);
        const record = this.byTool.get(toolId);
        const isCurrent = () => record && this.byTool.get(toolId) === record
            && !record.workspace.isDestroyed() && record.workspace.id === senderId
            && !record.child.isDestroyed() && record.child.getURL() === record.url
            && session?.streamId === streamId && !session.exit && !session.stopping
            && hasOwner(session, record.child.id);
        const standalone = isCurrent() && lookup(record.child.id);
        if (!standalone) return embedded;
        if (embedded) return null;
        return { ...standalone, assertCurrent() {
            requireCurrentController();
            if (!isCurrent() || lookup(senderId)) throw new Error('Original network presentation has ended');
            standalone.assertCurrent();
        } };
    }
}

module.exports = { NetworkPresentations };
