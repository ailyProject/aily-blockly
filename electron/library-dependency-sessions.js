const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { isCoderHistoryRequest, librarySubmission } = require('./library-environment-journal');
const { rootAttachment, storageExecutor } = require('./project-file-lock-owner');
const stableRequest = value => Array.isArray(value) ? value.map(stableRequest) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stableRequest(value[key])])) : value;
const sameRequest = (left, right) => JSON.stringify(stableRequest({ ...left, operation: 'library-change' }))
  === JSON.stringify(stableRequest({ ...right, operation: 'library-change' }));
const fault = (code, message) => Object.assign(new Error(message), { code });
const notStarted = (code, message) => Object.assign(fault(code, message), { commandDispatched: false });
const isRequestId = value => typeof value === 'string' && /^env1-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const identifiedWrite = operation => operation === 'mutate' || operation === 'removeLocal';

/** Keep persistence behind the entire validation/npm/source transaction.
 * Editor content is saved separately; successful library edits are durable. */
class LibraryDependencySessions {
  capabilities() { return { dependencyEnvironmentVersion: 2, blocklyLibraryIsolation: true }; }

  constructor(libraries, { timeoutMs = 300_000, cancellationWaitMs = 5_000 } = {}) {
    this.libraries = libraries;
    this.timeoutMs = timeoutMs;
    this.cancellationWaitMs = cancellationWaitMs;
    this.sessions = new Map();
    this.requests = new Map();
  }

  async readStatus(project, reader) {
    const root = this.libraries.root(project);
    const busy = () => this.libraries.queues.has(root) || this.sessions.has(root);
    try {
      const status = busy() ? this.libraries.status(root) : await this.libraries.settleEnvironment(root, reader);
      return { ...status, busy: busy() };
    } catch (error) {
      if (error?.code !== 'ABS_TRANSACTION_PENDING') throw error;
      // Looking up the saved board and libraries can proceed without settling
      // another writer. Keep admission blocked and preserve linked work.
      const status = this.libraries.status(root);
      if (status.dirty || status.environment) throw error;
      return { ...status, busy: true };
    }
  }

  async run(operation, project, request, token, control) {
    if (operation === 'capabilities') return this.capabilities();
    if (operation === 'status') return this.readStatus(project);
    if (operation === 'getBlocklyLibraryInstallFailures') {
      if (token) throw new Error('Invalid transaction operation');
      return this.libraries.getBlocklyLibraryInstallFailures(project);
    }
    const root = this.libraries.root(project);
    if (operation === 'cancelEnvironment') return this.cancelEnvironment(root, request);
    if (operation === 'recover') {
      if (request?.action === 'resolve' && this.sessions.has(root)) return {
        ok: false, code: 'LIBRARY_DEPENDENCY_RECOVERY_BUSY', message: 'A dependency transaction still owns this project; no decision was applied.' };
      try { return { ok: true, ...await this.libraries.recover(root, request),
        busy: this.libraries.queues.has(root) || this.sessions.has(root) }; }
      catch (error) { return { ok: false, code: error.code || 'LIBRARY_DEPENDENCY_RECOVERY_FAILED', message: error.message,
        ...(error.dependencyConflict ? { dependencyConflict: error.dependencyConflict } : {}) }; }
    }
    if (operation === 'observeEnvironment' || operation === 'historyDiscard') {
      // Original receipts and exact in-memory history cleanup own no writer.
      if (token) throw new Error('Invalid transaction operation');
      return this.libraries[operation](root, request);
    }
    if (!token && request?.requestId && operation === 'historyBegin') {
      const { requestId, expiresAt } = request;
      const assertActive = () => {
        if (!isRequestId(requestId) || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())
          throw notStarted('LIBRARY_OPERATION_EXPIRED', 'The original library preparation expired.');
      };
      assertActive();
      if (this.sessions.has(root) || this.libraries.queues.has(root))
        throw notStarted('LIBRARY_OPERATION_BUSY', 'A dependency writer already owns this project.');
      return this.libraries.historyBegin(root, request, { assertActive });
    }
    if (!token && request?.requestId && identifiedWrite(operation)) {
      return this.runIdentifiedWrite(operation, root, request);
    }
    if (operation === 'begin') {
      const originalRequest = request?.originalRequest;
      const tracked = isCoderHistoryRequest(originalRequest);
      if (tracked && (!isRequestId(originalRequest.requestId) || request.requireClean !== true
        || Object.keys(originalRequest).length !== 2)) throw notStarted('LIBRARY_OPERATION_INVALID', 'Invalid Coder dependency history request.');
      while (this.sessions.has(root)) await this.sessions.get(root).done;
      if (request?.requireClean && this.libraries.status(root).dirty) {
        throw notStarted('LIBRARY_CHANGES_UNSAVED', '请先保存或放弃手动库变更。');
      }
      const session = { token: randomUUID(), control };
      session.done = new Promise(resolve => { session.release = resolve; });
      this.sessions.set(root, session);
      try {
        await this.libraries.queues.get(root);
        control?.assertActive();
        if (request?.requireClean && this.libraries.status(root).dirty) {
          throw notStarted('LIBRARY_CHANGES_UNSAVED', '请先保存或放弃手动库变更。');
        }
        session.snapshot = JSON.parse(JSON.stringify({ manifest: this.libraries.effective(root), state: this.libraries.states.get(root) }));
        session.snapshot.locals = this.libraries.locals.snapshot(root);
        session.snapshot.environmentAttempt = await this.libraries.beginEnvironmentAttempt(root, originalRequest, control);
        if (tracked) session.coderHistoryRequestId = originalRequest.requestId;
        this.expire(root, session);
        return { transaction: session.token };
      } catch (error) { this.finish(root, session); throw error; }
    }
    const session = this.sessions.get(root);
    if (token && (!session || token !== session.token || session.closing)) throw new Error('Library transaction expired');
    if (operation === 'end' || operation === 'abort') {
      if (!token) throw new Error('Library transaction token required');
      session.closing = true;
      try {
        await this.libraries.queues.get(root)?.catch(() => {});
        if (operation === 'end') {
          session.control?.assertActive();
          await this.libraries.save(root, { prepareSources: true, control: session.control,
            onPublish: () => { session.publishing = true; } });
        }
        const shouldRestore = operation === 'abort' && (!session.publishing || !!session.control?.failure);
        if (shouldRestore && (session.publishing || JSON.stringify(this.libraries.states.get(root)) !== JSON.stringify(session.snapshot.state)
          || this.libraries.locals.snapshot(root).size !== session.snapshot.locals.size)) {
          await this.libraries.restore(root, session.snapshot);
        }
        if (shouldRestore) await this.libraries.finishAbortedEnvironmentAttempt(root, session.snapshot.environmentAttempt);
      } catch (error) {
        // The caller can still abort preparation. Once publication starts,
        // retain staged recovery state rather than hiding a partial save.
        session.closing = false;
        if (operation === 'abort') this.finish(root, session);
        else this.expire(root, session);
        throw error;
      }
      let dependencyEnvironment;
      try {
        if (operation === 'end' && session.coderHistoryRequestId) {
          const { environment } = await this.libraries.observeEnvironment(root, { requestId: session.coderHistoryRequestId });
          if (environment.status === 'completed' && environment.current === true && environment.beforeHashes)
            dependencyEnvironment = environment;
        }
      } catch {
        // Persistence already succeeded. A failed readback cannot roll it back or supply an exact history receipt.
      } finally { this.finish(root, session); }
      return { ...this.libraries.status(root), ...(dependencyEnvironment ? { dependencyEnvironment } : {}) };
    }
    if (!['mutate', 'patch', 'configure', 'reconcile', 'reconcileBlocklyLibraries', 'pendingEnvironment', 'settleLinkedEnvironment', 'removeLocal', 'prepare', 'save', 'discard', 'historyBegin', 'historyCommit', 'historyPreview', 'historyRestore'].includes(operation)) throw new Error('Invalid library operation');
    if (token && !['mutate', 'patch', 'removeLocal'].includes(operation)) throw new Error('Invalid transaction operation');
    if (session && !token) {
      await session.done;
      return this.run(operation, root, request);
    }
    if (!token && identifiedWrite(operation)) return this.runMutation(operation, root, request);
    return this.libraries[operation](root, request, session?.control);
  }

  async cancelEnvironment(root, request) {
    const requestId = request?.requestId;
    if (!isRequestId(requestId)) throw fault('LIBRARY_OPERATION_INVALID', 'Invalid original environment cancellation.');
    const key = root + '\0' + requestId;
    this.pruneRequests();
    const original = this.requests.get(key) || { retainUntil: Date.now() + this.timeoutMs };
    const { originalRequest } = request;
    let submission, retained;
    if (Object.keys(request).length !== 1) {
      const executor = storageExecutor();
      if (!originalRequest || Array.isArray(originalRequest) || typeof originalRequest !== 'object'
        || originalRequest.requestId !== requestId || Object.hasOwn(originalRequest, 'expiresAt')
        || !['install', 'remove'].includes(originalRequest.action)
        || !Number.isSafeInteger(executor.hostPid) || request.originalExecutorPid !== executor.hostPid
        || !isDeepStrictEqual(request.attachment, rootAttachment(root))) {
        throw fault('LIBRARY_OPERATION_INVALID', 'The original environment cancellation binding changed.');
      }
      submission = librarySubmission('mutate', originalRequest);
      if (request.requestDigest !== submission.requestDigest)
        throw fault('LIBRARY_OPERATION_INVALID', 'The original environment cancellation arguments changed.');
      retained = this.libraries.environment.find(root, requestId);
      if (original.submission && original.submission.requestDigest !== submission.requestDigest
        || retained && (retained.record.submission
          ? retained.record.submission.requestDigest !== submission.requestDigest
          : !sameRequest(retained.record.request, originalRequest))) {
        throw fault('LIBRARY_OPERATION_INVALID', 'The original environment cancellation does not match the existing request.');
      }
      original.submission ??= submission;
    }
    const cancelled = fault('LIBRARY_OPERATION_CANCELLED', 'The original library request was stopped.');
    this.requests.set(key, original);
    this.revoke(root, requestId, original, cancelled);
    if (original.done) await this.waitForCancellation(original.done);
    else if (submission && !retained) {
      // The existing checkpoint publication arbitrates a late writer, even
      // across Main instances. Only this original ID can be refused here.
      await this.libraries.rejectCancelledEnvironment(root, originalRequest, submission, cancelled);
    }
    return this.libraries.observeEnvironment(root, request);
  }

  async runIdentifiedWrite(operation, root, request) {
    const { requestId, expiresAt, ...input } = request;
    const now = Date.now();
    if (!isRequestId(requestId) || (expiresAt !== undefined
      && (!Number.isSafeInteger(expiresAt) || expiresAt > now + this.timeoutMs)))
      throw notStarted('LIBRARY_OPERATION_INVALID', 'Invalid library request deadline.');
    this.pruneRequests(now);
    const originalRequest = { requestId, ...input };
    const submission = librarySubmission(operation, originalRequest);
    const key = root + '\0' + requestId;
    const previous = this.requests.get(key);
    const retained = this.libraries.environment.find(root, requestId);
    if (previous?.submission && previous.submission.requestDigest !== submission.requestDigest
      || retained && (retained.record.submission
        ? retained.record.submission.requestDigest !== submission.requestDigest
        : !sameRequest(retained.record.request, originalRequest)))
      throw new Error('Original environment arguments changed.');
    if (retained || previous?.done) return this.libraries.observeEnvironment(root, request);
    const refuse = error => {
      if (!this.libraries.environment.rejectAdmission(root, originalRequest, submission, error)) {
        const stored = this.libraries.environment.find(root, requestId)?.record;
        if (!stored || stored.submission?.requestDigest !== submission.requestDigest) throw new Error('Original environment arguments changed.');
        return this.libraries.observeEnvironment(root, request);
      }
      throw error;
    };
    if (previous?.failure) return refuse(notStarted(previous.failure.code, previous.failure.message));

    const deadline = Math.min(expiresAt ?? Infinity, now + this.timeoutMs);
    const control = {
      submission, retainUntil: deadline,
      assertActive() {
        if (control.failure) throw control.failure;
        if (Date.now() >= deadline) {
          control.failure = (control.done ? fault : notStarted)('LIBRARY_OPERATION_EXPIRED', 'The original library request expired.');
          throw control.failure;
        }
      },
    };
    this.requests.set(key, control);
    try { control.assertActive(); }
    catch (error) { return refuse(error); }
    if (this.sessions.has(root) || this.libraries.queues.has(root)) {
      control.failure = notStarted('LIBRARY_OPERATION_BUSY', 'A dependency writer already owns this project. This installation was not started.');
      return refuse(control.failure);
    }
    const done = Promise.withResolvers();
    control.done = done.promise;
    const timer = setTimeout(() => this.revoke(root, requestId, control,
      fault('LIBRARY_OPERATION_EXPIRED', 'The original library request expired.')), deadline - Date.now());
    timer.unref?.();
    try { return await this.runMutation(operation, root, originalRequest, control); }
    catch (error) { if (error.commandDispatched === false) return refuse(error); throw error; }
    finally { clearTimeout(timer); control.settled = true; done.resolve(); }
  }

  pruneRequests(now = Date.now()) {
    for (const [key, value] of this.requests)
      if (value.retainUntil <= now && (!value.done || value.settled)) this.requests.delete(key);
  }

  async runMutation(operation, root, request, control) {
    let transaction;
    try {
      transaction = (await this.run('begin', root, { originalRequest: request, requireClean: !!control }, undefined, control)).transaction;
      control?.assertActive();
      await this.run(operation, root, request, transaction);
      control?.assertActive();
      return await this.run('end', root, undefined, transaction);
    } catch (error) {
      try { if (transaction) await this.run('abort', root, undefined, transaction); }
      catch (rollback) {
        throw Object.assign(new AggregateError([error, rollback], `${error.message}; 库还原失败: ${rollback.message}`), { code: error.code });
      }
      throw control?.failure ?? error;
    }
  }

  revoke(root, requestId, control, error) {
    control.failure ??= error;
    control.stop ??= this.libraries.cancelEnvironmentWorkers(root, requestId).catch(() => {});
  }

  async waitForCancellation(done) {
    let timer;
    try {
      await Promise.race([done, new Promise(resolve => { timer = setTimeout(resolve, this.cancellationWaitMs); })]);
    } finally { clearTimeout(timer); }
  }

  finish(root, session) {
    clearTimeout(session.timer);
    if (session.snapshot?.environmentAttempt) this.libraries.endEnvironmentAttempt(root, session.snapshot.environmentAttempt);
    if (this.sessions.get(root) === session) this.sessions.delete(root);
    session.release();
  }

  expire(root, session) {
    clearTimeout(session.timer);
    if (session.control) return;
    session.timer = setTimeout(() => {
      void this.run('abort', root, undefined, session.token).catch(() => {});
    }, this.timeoutMs);
    session.timer.unref?.();
  }
}

module.exports = { LibraryDependencySessions };
