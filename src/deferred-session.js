// A saved chat is only a local view until the user sends a message.
export function deferredSession({ id, cwd, provider, aiId, resume, store, modelSwitch, permissionMode, thinking, limitsOf }) {
  return {
    id, cwd, provider, aiId, sdkSessionId: resume, store, modelSwitch, permissionMode, thinking, limitsOf,
    deferred: true, busy: false,
    async contextUsage() { return null; },
    async interrupt() {},
    close() {},
    async setPermissionMode(mode) { this.permissionMode = mode; },
    async setThinking(level) { this.thinking = level; },
  };
}
