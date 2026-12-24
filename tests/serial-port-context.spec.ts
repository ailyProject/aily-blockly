import { SerialService } from '../src/app/services/domains/device/serial.service';
import { selectSerialPort } from '../src/app/services/domains/device/serial/serial-port-selection';

describe('serial host selection', () => {
  it('keeps unidentified macOS accessories visible without recommending them for upload', () => {
    const ports = ['XiaomiBuds5', 'Bluetooth-Incoming-Port', 'debug-console'].map(name => ({ name: '/dev/cu.' + name }));
    const selection = selectSerialPort(ports);
    expect(selection.selected).toBeNull();
    expect(selection.candidates.length).toBe(3);
    expect(selectSerialPort([{ name: '/dev/tty.XiaomiBuds5' }]).selected).toBeNull();
    expect(selectSerialPort(ports, { requestedPort: ports[0].name }).selected).toBe(ports[0]);
    expect(selectSerialPort(ports, { currentPort: ports[0].name }).selected).toBe(ports[0]);
    for (const device of [{ name: '/dev/cu.usbmodem101' }, { name: '/dev/cu.Board', vendorId: '2341' }, { name: 'COM4' }]) {
      expect(selectSerialPort([...ports, device]).selected).toBe(device);
    }
  });

  it('publishes a coherent serial selection once and excludes debugger/network targets', async () => {
    const service = new SerialService({} as any);
    service.currentPort = 'COM20'; service.currentPortInfo = { name: 'COM20', type: 'serial' };
    await Promise.resolve();
    expect(service.selectedPort$.value).toEqual({ path: 'COM20', revision: 1 });
    service.currentPort = 'COM20'; await Promise.resolve();
    expect(service.selectedPort$.value?.revision).toBe(1);
    service.currentPort = 'network-ota:host'; service.currentPortInfo = { type: 'network' };
    await Promise.resolve(); expect(service.selectedPort$.value).toBeNull();
    service.currentPort = 'COM21'; service.currentPortInfo = { type: 'debugger' };
    await Promise.resolve(); expect(service.selectedPort$.value).toBeNull();
  });

  it('does not broadcast an inactive Coder project selection into the main monitor', async () => {
    const service = new SerialService({} as any);
    service.currentPort = 'COM20'; service.currentPortInfo = { type: 'serial' };
    const child = Object.assign(Object.create(service), { currentPort: 'COM187', currentPortInfo: { type: 'serial' } }) as SerialService;
    await Promise.resolve();
    expect(child.selectedPort$.value?.path).toBe('COM187');
    expect(service.selectedPort$.value?.path).toBe('COM20');
    expect(child.selectedPort$).not.toBe(service.selectedPort$);
  });
});
