import { fakeAsync, flushMicrotasks, TestBed, tick } from '@angular/core/testing';
import { TranslateService } from '@ngx-translate/core';
import { ProbeRsService } from '@domain/build/public-api';
import { Subject } from 'rxjs';
import { _UploaderService } from './uploader.service';

describe('Uploader command lifecycle during project close', () => {
  let original: any;
  let service: any;
  let output: Subject<any>;

  beforeEach(() => {
    original = { path: window['path'], fs: window['fs'], builder: window['builder'], cloudBuild: window['cloudBuild'] };
    window['path'] = {
      join: (...parts: string[]) => parts.join('/'),
      basename: (path: string) => path.split('/').pop(),
      getAppDataPath: () => '/sdk',
      getAilyChildPath: () => '/child',
    };
    window['fs'] = {
      existsSync: () => true, mkdirSync() {}, copySync() {}, writeFileSync() {},
      statSync: () => ({ size: 123 }),
    };
    output = new Subject();
    TestBed.configureTestingModule({ providers: [
      { provide: TranslateService, useValue: { instant: (key: string) => key } },
      { provide: ProbeRsService, useValue: { isProbeAvailable: jasmine.createSpy('probe').and.resolveTo(true) } },
    ] });
    service = TestBed.runInInjectionContext(() => Reflect.construct(_UploaderService, []));
    service.projectService = {
      beginBuildBackendOperation: () => ({ local: false, release() {} }),
      isCloudBuild: () => false, requireBoardBuildAccess: async () => {}, captureCurrentProjectGuard: () => () => true,
      currentProjectPath: '/project', isProjectTransitionInProgress: () => false,
      getProjectDependencySession: (projectPath: string) => ({ projectPath, projectSessionId: 'upload-opening' }),
      isAilyCodeProject: () => false, getBuildPath: async () => '/project/build',
      getBoardJson: async () => ({ name: 'board', uploadParam: 'flash' }),
      getBoardModule: async () => 'board', isCdcOnBootEnabledForProject: async () => false,
      getSoftdeviceHexPath: async () => '/sdk/softdevice.hex',
    };
    service.translate = { instant: (key: string) => key };
    service.serialService = { currentPort: 'COM1', currentPortInfo: { type: 'serial' } };
    service._builderService = { passed: true, lastCode: 'code', currentProjectPath: '/project',
      getCurrentBuildPath: () => service.projectService.getBuildPath(),
      isPreprocessing: () => false, waitForUploadPreprocess: async () => {}, canReuseBuildForUpload: async () => true };
    service.blocklyService = { runWithPreparedProjectCode: async () => 'code' };
    service.workflowService = { startUpload: () => true, finishUpload: jasmine.createSpy('finishUpload') };
    service.noticeService = { update: jasmine.createSpy('notice') };
    service.logService = { update() {} };
    service.cmdService = {
      spawn: jasmine.createSpy('spawn').and.returnValue(output),
      run: jasmine.createSpy('run').and.returnValue(output),
      kill: jasmine.createSpy('kill').and.resolveTo(true),
    };
    service.uploaderBleService = { cancel() {}, findFirmwareFile: () => '/project/build/firmware.bin' };
    service.getNetworkOtaTarget = () => ({ host: '127.0.0.1', port: 80, username: '', password: '', uploadPath: '/' });
    service.appendUploadLog = () => {};
    service.logNetworkOtaUpload = () => {};
  });

  afterEach(() => Object.assign(window, original));

  for (const mode of ['ble', 'network-ota']) {
    it(`stops ${mode} and clears upload state when firmware selection is ambiguous`, async () => {
      service.uploadInProgress = true;
      service._builderService.isUploading = true;
      service.handleUploadError = jasmine.createSpy('handleUploadError');
      service.uploaderBleService.findFirmwareFile = () => { throw new Error('FIRMWARE_AMBIGUOUS: sketch.bin, old.bin'); };
      const result = mode === 'ble' ? service.uploadByBle('/build', {}) : service.uploadByNetworkOta('/build', {});
      await expectAsync(result).toBeRejectedWith(jasmine.objectContaining({state: 'error', text: jasmine.stringMatching('FIRMWARE_AMBIGUOUS')}));
      expect(service.uploadInProgress).toBeFalse();
      expect(service._builderService.isUploading).toBeFalse();
      expect(service.workflowService.finishUpload).toHaveBeenCalledWith(false, jasmine.stringMatching('FIRMWARE_AMBIGUOUS'));
      expect(service.cmdService.spawn).not.toHaveBeenCalled();
    });
  }

  it('NativeOwnership denies cached and prepared firmware after a failed open before touching the device', async () => {
    service.projectService.getBlocklyProjectLoadStatus = () => ({ error: 'invalid saved canvas', ready: false });
    const start = spyOn(service.workflowService, 'startUpload');
    const backend = spyOn(service.projectService, 'beginBuildBackendOperation');
    for (const request of [undefined, { projectPath: '/project', port: 'COM1', preparedFirmware: {} }]) {
      await expectAsync(service.upload(request)).toBeRejectedWith(jasmine.objectContaining({
        code: 'PROJECT_LOAD_FAILED', uploadStarted: false, uploadOutcome: 'not-started',
      }));
    }
    expect(start).not.toHaveBeenCalled();
    expect(backend).not.toHaveBeenCalled();
    expect(service.cmdService.spawn).not.toHaveBeenCalled();
    expect(service.cmdService.run).not.toHaveBeenCalled();
    expect(service.uploadInProgress).toBeFalsy();
  });

  it('NativeOwnership cancels a pending upload when project loading fails during firmware verification', async () => {
    let failed = false;
    service.projectService.getBlocklyProjectLoadStatus = () => failed ? { error: 'incomplete canvas' } : { ready: true };
    service._builderService.canReuseBuildForUpload = async () => { failed = true; return true; };
    const start = spyOn(service.workflowService, 'startUpload');
    await expectAsync(service.upload({ projectPath: '/project', port: 'COM1', preparedFirmware: {} }))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'PROJECT_LOAD_FAILED', uploadStarted: false, uploadOutcome: 'not-started' }));
    expect(start).not.toHaveBeenCalled();
    expect(service.cmdService.spawn).not.toHaveBeenCalled();
    expect(service.uploadInProgress).toBeFalse();
    expect(service.activeUpload).toBeUndefined();
  });

  function startProgressUpload() {
    const outcome = { result: null as any, rejected: false };
    service.upload().then(value => { outcome.result = value; }, error => {
      outcome.result = error;
      outcome.rejected = true;
    });
    flushMicrotasks();
    return {
      outcome,
      emit: (...lines: string[]) => output.next({ type: 'stdout', data: lines.join('\r\n') + '\r\n', streamId: 'local-upload' }),
      progress: () => service.noticeService.update.calls.allArgs()
        .map(args => args[0].progress).filter(value => value !== undefined).pop(),
    };
  }

  for (const code of [2, null]) {
    it('retains an unknown result when the process stops after writing with code ' + code, fakeAsync(() => {
      const f = startProgressUpload();
      f.emit('Writing at 0x0005446e... (18 %)', 'Hash of data verified.');
      output.next({ type: 'close', code, signal: code == null ? 'SIGKILL' : undefined, streamId: 'local-upload' });
      output.complete();
      flushMicrotasks();
      expect(f.outcome.rejected).toBeTrue();
      expect(f.outcome.result).toEqual(jasmine.objectContaining({
        code: 'PROJECT_UPLOAD_RESULT_UNCONFIRMED', uploadStarted: true, uploadOutcome: 'unknown',
      }));
      expect(service.activeUpload).toBeUndefined();
    }));
  }

  it('does not log into a replacement project or report validation as a failed compile', async () => {
    delete service.appendUploadLog;
    let attached = true;
    service.projectService.captureCurrentProjectGuard = () => () => attached;
    service.projectService.isAilyCodeProject = () => true;
    service.hostBuilderService = { canReuseBuildForUpload: async () => { attached = false; throw new Error('directory changed'); } };
    window['builder'] = { canReuseCoderUpload: () => true };
    window['fs'].appendFileSync = jasmine.createSpy('append');
    await expectAsync(service.upload()).toBeRejectedWith(jasmine.objectContaining({
      code: 'PROJECT_UPLOAD_CONTEXT_CHANGED', uploadStarted: false, uploadOutcome: 'not-started',
    }));
    expect(window['fs'].appendFileSync).not.toHaveBeenCalled();
    expect(service.noticeService.update.calls.mostRecent().args[0].text).toContain('SOURCE_STALE.project');
    expect(service.cmdService.spawn).not.toHaveBeenCalled();
    expect(service.activeUpload).toBeUndefined();
  });

  it('refuses a confirmed serial retry when the current program needs a new build', async () => {
    service._builderService.canReuseBuildForUpload = async () => false;
    service._builderService.build = jasmine.createSpy('newBuild');
    await expectAsync(service.upload(undefined, undefined, { assertCurrent() {}, retry: true }))
      .toBeRejectedWith(jasmine.objectContaining({
        code: 'SERIAL_RETRY_FIRMWARE_CHANGED', uploadStarted: false, uploadOutcome: 'not-started',
      }));
    expect(service._builderService.build).not.toHaveBeenCalled();
    expect(service.cmdService.spawn).not.toHaveBeenCalled();
  });

  it('checks the serial number again immediately before dispatching a retry', async () => {
    service.serialService.currentPortInfo.serialNumber = 'original';
    service.serialService.getSerialPorts = async () => [{ type: 'serial', name: 'COM1', serialNumber: 'replacement' }];
    await expectAsync(service.upload(undefined, undefined, { assertCurrent() {}, retry: true }))
      .toBeRejectedWith(jasmine.objectContaining({
        code: 'SERIAL_RETRY_DEVICE_CHANGED', uploadStarted: false, uploadOutcome: 'not-started',
      }));
    expect(service.cmdService.spawn).not.toHaveBeenCalled();
  });

  it('preserves a known pre-write failure for an explicitly authorized retry', fakeAsync(() => {
    const f = startProgressUpload();
    f.emit('Could not connect to device.');
    output.next({ type: 'close', code: 2, streamId: 'local-upload' });
    output.complete();
    flushMicrotasks();
    expect(f.outcome.result).toEqual(jasmine.objectContaining({ uploadStarted: true, uploadOutcome: 'failed' }));
  }));

  it('reports an abnormal tool exit reported by the wrapper even without progress output', fakeAsync(() => {
    const f = startProgressUpload();
    f.emit('[UPLOAD_TOOL_INTERRUPTED] tool stopped');
    output.next({ type: 'close', code: 1, streamId: 'local-upload' });
    output.complete();
    flushMicrotasks();
    expect(f.outcome.result).toEqual(jasmine.objectContaining({ uploadStarted: true, uploadOutcome: 'unknown' }));
  }));

  it('reports a boot identity failure before the managed upload starts', fakeAsync(() => {
    const f = startProgressUpload();
    output.error(Object.assign(new Error('native boot diagnostic'), { code: 'BUILD_BOOT_ID_UNAVAILABLE' }));
    flushMicrotasks();
    expect(f.outcome.result).toEqual(jasmine.objectContaining({ code: 'BUILD_BOOT_ID_UNAVAILABLE',
      text: 'BLOCKLY_EDITOR.BUILD.BOOT_ID_UNAVAILABLE', uploadStarted: false, uploadOutcome: 'not-started' }));
    expect(service.noticeService.update.calls.mostRecent().args[0].detail).toContain('native boot diagnostic');
  }));

  it('reports an occupied physical serial port instead of the uploader exit code', fakeAsync(() => {
    const f = startProgressUpload();
    f.emit("A fatal error occurred: Could not open COM1, the port is busy or doesn't exist.",
      '([Errno 16] could not open port COM1: [Errno 16] Resource busy: COM1)');
    output.next({ type: 'close', code: 2, streamId: 'local-upload' });
    output.complete();
    flushMicrotasks();
    expect(f.outcome.rejected).toBeTrue();
    expect(f.outcome.result).toEqual(jasmine.objectContaining({
      state: 'error',
      code: 'SERIAL_PORT_BUSY',
      text: 'BLOCKLY_EDITOR.UPLOAD.SERIAL_PORT_BUSY',
    }));
    expect(service.noticeService.update).toHaveBeenCalledWith(jasmine.objectContaining({
      state: 'error',
      text: 'BLOCKLY_EDITOR.UPLOAD.SERIAL_PORT_BUSY',
    }));
  }));

  for (const [format, line, expected] of [
    ['avrdude hash bar', 'Writing | ################################################## | 78% 0.12s', 78],
    ['Unicode bar', 'Writing | ████████████████████████████████████████████████▉  | 98%', 98],
    ['page bar', '[==============================] 84% (11/13 pages)', 84],
    ['legacy esptool', 'Writing at 0x0005446e... (18 %)', 18],
    ['esptool bytes bar', 'Writing at 0x00a2b8d7 [============================> ] 97.1% 196608/202563 bytes...', 97],
    ['esptool bar without bytes', 'Writing at 0x00010000 [==============> ] 49.5%', 49],
    ['STM32 address verification', 'Wrote and verified address 0x08001700 (79.31%)', 79],
    ['STC32 byte count', 'Writing... 50.5% (93440/186880 bytes)', 50],
    ['percentage token', 'Transfer 70%done', 70],
    ['page count', '70% 13/18', 70],
    ['Progress label', 'Progress: 71%', 71],
    ['spaced Progress label', 'Progress: 71 %', 71],
    ['Chinese progress label', '进度：62%', 62],
  ] as const) {
    it(`preserves ${format} extraction`, fakeAsync(() => {
      const f = startProgressUpload();
      f.emit(line);
      expect(f.progress()).toBe(expected);
      expect(service.uploadCompleted).toBeFalse();
      output.complete(); flushMicrotasks();
      expect(f.outcome.result.state).toBe('done');
    }));
  }

  it('keeps ordinary percentages and incomplete STC32 output out of upload progress', fakeAsync(() => {
    const f = startProgressUpload();
    f.emit('CPU utilization: 50%', 'Writing... 50%', 'Writing... 50% (50/100 pages)');
    expect(f.progress()).toBe(0);
    expect(service.uploadCompleted).toBeFalse();
    output.complete(); flushMicrotasks();
  }));

  it('preserves direct and relayed probe-rs phase progress and completion', fakeAsync(() => {
    const f = startProgressUpload();
    for (const [line, expected] of [
      ['Erasing sectors 50%', 7],
      ['[probe-rs:phase] Programming 50%', 50],
      ['Verifying checksum 50%', 92],
      ['[probe-rs:phase] Finished', 100],
    ] as const) {
      f.emit(line);
      expect(f.progress()).toBe(expected);
    }
    expect(service.uploadCompleted).toBeTrue();
    output.complete(); flushMicrotasks();
    expect(f.outcome.result.state).toBe('done');
  }));

  it('preserves split progress lines and mixed carriage-return/newline delimiters', fakeAsync(() => {
    const f = startProgressUpload();
    const emit = (data: string) => output.next({ type: 'stdout', data, streamId: 'local-upload' });
    emit('Writing at 0x0005446e... (1');
    expect(f.progress()).toBe(0);
    emit('8 %)\rProgress: 40%\nWriting... 50% (50/100 bytes)\r\nProgress: 6');
    expect(f.progress()).toBe(50);
    emit('0%\r');
    emit('\n');
    expect(service.noticeService.update.calls.allArgs().map(args => args[0].progress))
      .toEqual([0, 18, 40, 50, 60]);
    output.complete(); flushMicrotasks();
    expect(f.outcome.result.state).toBe('done');
  }));

  it('tracks interleaved esptool v5 files without completing on the small boot files', fakeAsync(() => {
    const f = startProgressUpload();
    f.emit('Executing: esptool write-flash -z 0x0 "sketch.bootloader.bin" 0x8000 "sketch.partitions.bin" 0xe000 "boot_app0.bin" 0x10000 "sketch.bin"',
      "Writing 'sketch.bootloader.bin' at 0x00000000...",
      'Flash will be erased from 0x00000000 to 0x00004fff...',
      'Compressed 19984 bytes to 13015...',
      'Writing at 0x00004e10 [==============================] 100.0% 13015/13015 bytes...',
      'Hash of data verified.');
    expect(f.progress()).toBeLessThan(100);
    expect(service.uploadCompleted).toBeFalse();

    f.emit("Writing 'sketch.partitions.bin' at 0x00008000...",
      'Flash will be erased from 0x00008000 to 0x00008fff...',
      'Compressed 3072 bytes to 129...',
      'Writing at 0x00008c00 [==============================] 100.0% 129/129 bytes...',
      'Hash of data verified.',
      "Writing 'boot_app0.bin' at 0x0000e000...",
      'Flash will be erased from 0x0000e000 to 0x0000ffff...',
      'Compressed 8192 bytes to 47...',
      'Writing at 0x00010000 [==============================] 100.0% 47/47 bytes...',
      'Hash of data verified.',
      "Writing 'sketch.bin' at 0x00010000...",
      'Flash will be erased from 0x00010000 to 0x0044cfff...',
      'Compressed 4440768 bytes to 2927671...');
    let previous = f.progress();
    for (const percent of [25, 50, 99]) {
      f.emit(`Writing at 0x00200000 [==============>               ] ${percent}.0% ${Math.floor(2927671 * percent / 100)}/2927671 bytes...`);
      expect(f.progress()).toBeGreaterThan(previous);
      expect(f.progress()).toBeLessThan(100);
      previous = f.progress();
    }
    f.emit('Writing at 0x0044c2c0 [==============================] 100.0% 2927671/2927671 bytes...');
    expect(f.progress()).toBeLessThan(100);
    f.emit('Hash of data verified.', 'Hard resetting via RTS pin...');
    expect(f.progress()).toBe(100);
    output.next({ type: 'close', code: 0, streamId: 'local-upload' });
    output.complete(); flushMicrotasks();
    expect(f.outcome.rejected).toBeFalse();
    expect(f.outcome.result.state).toBe('done');
  }));

  it('tracks multiple changed-sector blocks within one file after skipping unchanged boot files', fakeAsync(() => {
    window['fs'].statSync = () => ({ size: 0x10000 });
    const f = startProgressUpload();
    f.emit('Executing: flasher --esptool esptool write-flash -z 0x0 "bootloader.bin" 0x8000 "partitions.bin" 0xe000 "boot_app0.bin" 0x10000 "sketch.bin"',
      "Writing 'bootloader.bin' at 0x00000000...",
      'No changed sectors found, verifying if data is in flash...',
      "'bootloader.bin' at 0x00000000 verified.",
      "Writing 'partitions.bin' at 0x00008000...",
      'No changed sectors found, verifying if data is in flash...',
      "'partitions.bin' at 0x00008000 verified.",
      "Writing 'boot_app0.bin' at 0x0000e000...",
      'Compressed 8192 bytes to 47...',
      'Writing at 0x00010000 [==============================] 100.0% 47/47 bytes...',
      'Hash of data verified.',
      "Writing 'sketch.bin' at 0x00010000...",
      'Changed data sectors found, fast reflashing...',
      'Reflashing 1 changed sector at 0x00010000...',
      'Flash will be erased from 0x00010000 to 0x00010fff...',
      'Compressed 4096 bytes to 2048...',
      'Writing at 0x00011000 [==============================] 100.0% 2048/2048 bytes...',
      'Wrote 4096 bytes (2048 compressed) at 0x00010000 in 0.1 seconds (327.7 kbit/s).');
    expect(f.progress()).toBeGreaterThanOrEqual(75);
    expect(f.progress()).toBeLessThan(80);
    expect(service.uploadCompleted).toBeFalse();

    let previous = f.progress();
    f.emit('Reflashing 11 changed sectors at 0x00014000...',
      'Flash will be erased from 0x00014000 to 0x0001efff...',
      'Compressed 45056 bytes to 20000...');
    for (const [address, percent] of [['00014000', 0], ['00018000', 50], ['0001f000', 100]]) {
      f.emit(`Writing at 0x${address} [==============>               ] ${percent}.0% ${Number(percent) * 200}/20000 bytes...`);
      expect(f.progress()).toBeGreaterThan(previous);
      expect(f.progress()).toBeLessThan(100);
      previous = f.progress();
    }
    expect(service.uploadCompleted).toBeFalse();
    f.emit('Verifying written data...', 'Hash of data verified.', 'Hard resetting via RTS pin...');
    expect(f.progress()).toBe(100);
    output.next({ type: 'close', code: 0, streamId: 'local-upload' });
    output.complete(); flushMicrotasks();
    expect(f.outcome.rejected).toBeFalse();
    expect(f.outcome.result.state).toBe('done');
  }));

  it('completes unchanged files from their filename verification without write percentages', fakeAsync(() => {
    const f = startProgressUpload();
    f.emit('Executing: esptool write-flash -z 0x0 "bootloader.bin" 0x10000 "sketch.bin"',
      "Writing 'bootloader.bin' at 0x00000000...",
      'No changed sectors found, verifying if data is in flash...',
      "'bootloader.bin' at 0x00000000 verified.");
    expect(f.progress()).toBe(50);
    expect(service.uploadCompleted).toBeFalse();
    f.emit("Writing 'sketch.bin' at 0x00010000...",
      'No changed sectors found, verifying if data is in flash...');
    expect(f.progress()).toBe(50);
    f.emit("'sketch.bin' at 0x00010000 verified.", 'Hard resetting via RTS pin...');
    expect(f.progress()).toBe(100);
    output.next({ type: 'close', code: 0, streamId: 'local-upload' });
    output.complete(); flushMicrotasks();
    expect(f.outcome.rejected).toBeFalse();
    expect(f.outcome.result.state).toBe('done');
  }));

  it('keeps byte weighting for legacy esptool ranges announced before compression', fakeAsync(() => {
    const f = startProgressUpload();
    f.emit('Executing: esptool write_flash -z 0x0 "bootloader.bin" 0x1000 "sketch.bin"',
      'Flash will be erased from 0x00000000 to 0x00000fff...',
      'Flash will be erased from 0x00001000 to 0x00009fff...',
      'Compressed 4096 bytes to 1024...',
      'Writing at 0x00001000 [==============================] 100.0% 1024/1024 bytes...',
      'Hash of data verified.');
    expect(f.progress()).toBe(10);
    f.emit('Compressed 36864 bytes to 18432...',
      'Writing at 0x00005000 [==============>               ] 50.0% 9216/18432 bytes...');
    expect(f.progress()).toBe(55);
    f.emit('Writing at 0x0000a000 [==============================] 100.0% 18432/18432 bytes...',
      'Hash of data verified.');
    expect(f.progress()).toBe(100);
    output.next({ type: 'close', code: 0, streamId: 'local-upload' });
    output.complete(); flushMicrotasks();
    expect(f.outcome.result.state).toBe('done');
  }));

  it('tracks uncompressed esptool files started by filename headers', fakeAsync(() => {
    const f = startProgressUpload();
    f.emit('Executing: esptool write-flash 0x0 "bootloader.bin" 0x1000 "sketch.bin"',
      "Writing 'bootloader.bin' at 0x00000000...",
      'Flash will be erased from 0x00000000 to 0x00000fff...',
      'Writing at 0x00001000 [==============================] 100.0% 4096/4096 bytes...',
      "'bootloader.bin' at 0x00000000 verified.");
    const firstFileProgress = f.progress();
    expect(firstFileProgress).toBeLessThan(100);
    f.emit("Writing 'sketch.bin' at 0x00001000...",
      'Flash will be erased from 0x00001000 to 0x00009fff...',
      'Writing at 0x00005000 [==============>               ] 50.0% 18432/36864 bytes...');
    expect(f.progress()).toBeGreaterThan(firstFileProgress);
    f.emit("'sketch.bin' at 0x00001000 verified.");
    output.next({ type: 'close', code: 0, streamId: 'local-upload' });
    output.complete(); flushMicrotasks();
    expect(f.outcome.result.state).toBe('done');
  }));

  it('rejects a failed process even after esptool reports 100 percent written', fakeAsync(() => {
    const f = startProgressUpload();
    f.emit('Executing: esptool write-flash -z 0x10000 "sketch.bin"',
      'Flash will be erased from 0x00010000 to 0x00019fff...',
      'Compressed 40960 bytes to 20480...',
      'Writing at 0x0001a000 [==============================] 100.0% 20480/20480 bytes...');
    output.next({ type: 'close', code: 2, streamId: 'local-upload' });
    output.complete(); flushMicrotasks();
    expect(f.outcome.rejected).toBeTrue();
    expect(f.outcome.result.state).toBe('error');
    expect(service.workflowService.finishUpload).toHaveBeenCalledWith(false, jasmine.any(String));
  }));

  it('stops before spawning the Coder upload command when the probe disappears during build', async () => {
    service.projectService.isAilyCodeProject = () => true;
    service.projectService.getBoardJson = async () => ({ name: 'board', linkUploadParam: 'probe-rs download' });
    service.serialService = { currentPort: 'DAP', currentPortInfo: {
      type: 'debugger', name: 'DAP', probeVidPid: '1234:5678', probeSerial: 'original',
    } };
    service.hostBuilderService = { build: async () => {
      service.probeRs.isProbeAvailable.and.resolveTo(false);
      return { state: 'done' };
    } };
    await expectAsync(service.upload()).toBeRejectedWith(jasmine.objectContaining({
      code: 'UPLOAD_PROBE_UNAVAILABLE', uploadStarted: false, uploadOutcome: 'not-started',
    }));
    expect(service.probeRs.isProbeAvailable).toHaveBeenCalledOnceWith('1234:5678', 'original');
    expect(service.cmdService.spawn).not.toHaveBeenCalled();
    expect(service.uploadInProgress).toBeFalse();
  });

  for (const editor of ['Blockly', 'Coder']) {
    const probe = { type: 'debugger', name: 'CMSIS-DAP', probeVidPid: '1234:5678', probeSerial: 'probe-02' };
    for (const type of ['serial', 'debugger']) {
      it(`${editor} passes the selected ${type} device and its board command to the upload script`, fakeAsync(() => {
        service.projectService.isAilyCodeProject = () => editor === 'Coder';
        service.projectService.getBoardJson = async () => ({
          name: 'board', uploadParam: '[--use_1200bps_touch,--wait_for_upload_port] serial-flash',
          linkUploadParam: 'probe-rs download',
        });
        window['builder'] = { canReuseCoderUpload: async () => true };
        service.hostBuilderService = { canReuseBuildForUpload: async () => true };
        const debuggerUpload = type === 'debugger';
        if (debuggerUpload) service.serialService = { currentPort: probe.name, currentPortInfo: probe };
        const writeConfig = spyOn(window['fs'], 'writeFileSync');
        const { outcome } = startProgressUpload();
        output.complete();
        flushMicrotasks();

        expect(outcome.result?.state).toBe('done');
        expect(service.cmdService.spawn).toHaveBeenCalledTimes(1);
        const [configPath, raw] = writeConfig.calls.mostRecent().args;
        expect(service.probeRs.isProbeAvailable).toHaveBeenCalledTimes(editor === 'Coder' && debuggerUpload ? 1 : 0);
        expect(service.cmdService.spawn.calls.mostRecent().args[1]).toEqual(['/child/scripts/upload.js', configPath]);
        expect(JSON.parse(raw as string)).toEqual(jasmine.objectContaining({
          portType: type, serialPort: debuggerUpload ? probe.name : 'COM1',
          probeVidPid: debuggerUpload ? probe.probeVidPid : '', probeSerial: debuggerUpload ? probe.probeSerial : '',
          uploadParam: debuggerUpload ? 'probe-rs download' : 'serial-flash',
          use_1200bps_touch: !debuggerUpload, wait_for_upload: !debuggerUpload,
        }));
      }));
    }

    it(`${editor} rejects a probe without a board probe command instead of falling back to serial`, async () => {
      service.projectService.isAilyCodeProject = () => editor === 'Coder';
      service.serialService = { currentPort: probe.name, currentPortInfo: probe };
      const writeConfig = spyOn(window['fs'], 'writeFileSync');
      await expectAsync(service.upload()).toBeRejectedWith(jasmine.objectContaining({
        text: 'BLOCKLY_EDITOR.UPLOAD.MISSING_DEBUGGER_UPLOAD_PARAM', uploadStarted: false, uploadOutcome: 'not-started',
      }));
      expect(writeConfig).not.toHaveBeenCalled();
      expect(service.cmdService.spawn).not.toHaveBeenCalled();
    });

    for (const [lastBuild, selected, valid] of [
      ['local', 'cloud', true],
      ['cloud', 'local', true],
      ['local', 'cloud', false],
    ] as const) {
      it(`${editor} uploads after a separate ${lastBuild} build (preference=${selected}, reusable=${valid})`, fakeAsync(() => {
        const operation = {
          local: false,
          useLocal() { this.local = true; },
          useCloud() { this.local = false; },
          release() { this.local = false; },
        };
        Object.assign(service.projectService, {
          beginBuildBackendOperation: () => operation,
          isCloudBuild: () => selected === 'cloud' && !operation.local,
          isAilyCodeProject: () => editor === 'Coder',
          assertProjectDependencySession() {},
        });
        window['builder'] = { canReuseBlocklyUpload: async () => true, canReuseCoderUpload: async () => true };
        service.prepareCloudUploader = jasmine.createSpy('prepareCloudUploader').and.resolveTo('legacy');
        service.uploadCloudResult = jasmine.createSpy('uploadCloudResult').and.resolveTo({ state: 'done' });

        let origin: 'local' | 'cloud' = lastBuild;
        window['cloudBuild'] = {
          hasArtifact: async () => origin === 'cloud',
          artifactPath: async () => '/verified-cloud-artifact',
        };
        let rebuilt = false;
        const builder = editor === 'Blockly' ? service._builderService : (service.hostBuilderService = {});
        const checked: string[] = [];
        builder.canReuseBuildForUpload = async (_a, _b, backend = service.projectService.isCloudBuild() ? 'cloud' : 'local') => {
          checked.push(backend);
          return backend === origin && (valid || rebuilt);
        };
        builder.build = jasmine.createSpy('build').and.callFake(async () => {
          expect(service.projectService.isCloudBuild()).toBe(selected === 'cloud');
          rebuilt = true;
          origin = selected;
          return { state: 'done' };
        });
        const writeConfig = spyOn(window['fs'], 'writeFileSync');

        const { outcome } = startProgressUpload();
        output.complete();
        flushMicrotasks();

        expect(outcome.result?.state).toBe('done');
        expect(checked[0]).toBe(lastBuild);
        expect(builder.build).toHaveBeenCalledTimes(valid ? 0 : 1);
        const useLocalFirmware = (valid ? lastBuild : selected) === 'local';
        if (editor === 'Coder' && useLocalFirmware) {
          const config = JSON.parse(writeConfig.calls.mostRecent().args[1] as string);
          expect(config.verifyCoderBuild).toBeTrue();
          expect(outcome.result.selectedPort).toEqual({ type: 'serial', name: config.serialPort });
        } else expect(outcome.result.selectedPort).toBeUndefined();
        expect(service.cmdService.spawn).toHaveBeenCalledTimes(useLocalFirmware ? 1 : 0);
        expect(service.uploadCloudResult).toHaveBeenCalledTimes(useLocalFirmware ? 0 : 1);
        if (useLocalFirmware) {
          expect(JSON.parse(writeConfig.calls.mostRecent().args[1] as string).buildPath).toBe('/project/build');
        }
        expect(service.projectService.isCloudBuild()).toBe(selected === 'cloud');
      }));
    }
  }

  it('stops the local upload process after its cloud prerequisite was switched to local', fakeAsync(() => {
    const operation = { local: false, release: jasmine.createSpy('release') };
    Object.assign(service.projectService, {
      beginBuildBackendOperation: () => operation, isCloudBuild: () => !operation.local,
      assertProjectDependencySession() {},
    });
    service._builderService.canReuseBuildForUpload = async () => operation.local;
    service._builderService.build = async () => { operation.local = true; return { state: 'done' }; };
    service._builderService.cancel = jasmine.createSpy('cancelBuild');
    let result: any;
    service.upload().then(value => { result = value; }, error => { result = error; });
    flushMicrotasks();
    expect(service.cmdService.spawn).toHaveBeenCalledTimes(1);
    expect(service.cloudUploadInProgress).toBeFalse();
    const { streamId } = service.cmdService.spawn.calls.mostRecent().args[2];
    service.cancel(); flushMicrotasks();
    expect(service.cmdService.kill).toHaveBeenCalledWith(streamId, 12000, true);
    expect(result).toBeUndefined();
    expect(operation.release).not.toHaveBeenCalled();
    output.next({ type: 'close', code: 1, streamId, ownershipReleased: true });
    output.complete(); flushMicrotasks();
    expect(result.state).toBe('warn');
    expect(operation.release).toHaveBeenCalledTimes(1);
    expect(service.uploadInProgress).toBeFalse();
  }));

  it('stops a silent serial uploader at its deadline and settles only once it closes', fakeAsync(() => {
    const { outcome } = startProgressUpload();
    const { streamId } = service.cmdService.spawn.calls.mostRecent().args[2];
    tick(300000);
    expect(service.cmdService.kill).toHaveBeenCalledWith(streamId, 12000, true);
    expect(outcome.result).toBeNull();
    output.next({ type: 'close', code: 1, streamId, ownershipReleased: true });
    output.complete(); flushMicrotasks();
    expect(outcome.result).toEqual(jasmine.objectContaining({
      code: 'PROJECT_UPLOAD_TIMEOUT', uploadStarted: true, uploadOutcome: 'failed',
    }));
  }));

  for (const mode of ['serial', 'network-ota', 'softdevice']) {
    function start(): Promise<any> {
      if (mode === 'serial') return service.upload();
      if (mode === 'network-ota') return service.uploadByNetworkOta('/project/build', {});
      return service.flashSoftdevice('s110', 'COM1');
    }

    it(`${mode} starts the command in its project and reports completion`, fakeAsync(() => {
      let result: any;
      start().then(value => { result = value; });
      flushMicrotasks();
      const scope = { projectPath: '/project', projectSessionId: 'upload-opening' };
      if (mode === 'serial') {
        expect(service.cmdService.spawn).toHaveBeenCalledOnceWith('node', jasmine.any(Array),
          { shellProfile: false, cwd: '/project', streamId: jasmine.any(String),
            observeExit: true, requireOwnershipRelease: true, ...scope }, false);
      } else {
        expect(service.cmdService.run).toHaveBeenCalledOnceWith(jasmine.any(String), '/project', false, false, scope);
      }
      output.complete();
      flushMicrotasks();
      expect(mode === 'softdevice' ? result.success : result.state === 'done').toBeTrue();
    }));

    it(`${mode} does not spawn when its project starts closing during preparation`, fakeAsync(() => {
      let result: any;
      start().then(value => { result = value; }, error => { result = error; });
      service.projectService.isProjectTransitionInProgress = () => true;
      flushMicrotasks();
      expect(service.cmdService.spawn).not.toHaveBeenCalled();
      expect(service.cmdService.run).not.toHaveBeenCalled();
      expect(mode === 'softdevice' ? result.success : result.state === 'done').toBeFalse();
      expect(mode === 'softdevice' ? result.message : result.text).toContain('project is closing');
      if (mode !== 'softdevice') {
        expect(service.uploadInProgress).toBeFalse();
        expect(service._builderService.isUploading).toBeFalse();
        expect(service.workflowService.finishUpload).toHaveBeenCalledWith(false, jasmine.any(String));
      }
    }));
  }
});
