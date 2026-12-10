import { isSerialPortOpenBusy } from './serial-upload-conflict';

describe('serial upload port conflict', () => {
  const headline = "A fatal error occurred: Could not open COM4, the port is busy or doesn't exist.";
  const denied = "(could not open port 'COM4': PermissionError(13, '拒绝访问。', None, 5))";

  it('recognizes the Windows esptool output for the selected port without reading the localized error message', () => {
    expect(isSerialPortOpenBusy([headline, denied].join('\r\n'), 'COM4')).toBeTrue();
    expect(isSerialPortOpenBusy([headline, denied].join('\n'), String.raw`\\.\com4`)).toBeTrue();
  });

  it('recognizes a same-port sharing or lock violation without the esptool headline', () => {
    for (const error of [32, 33]) {
      const detail = `could not open port 'COM4': PermissionError(13, 'Windows error', None, ${error})`;
      expect(isSerialPortOpenBusy(detail, 'COM4')).toBeTrue();
    }
  });

  it('leaves a bare or unrelated access denial and a missing device in generic error handling', () => {
    expect(isSerialPortOpenBusy(headline, 'COM4')).toBeFalse();
    expect(isSerialPortOpenBusy(denied, 'COM4')).toBeFalse();
    expect(isSerialPortOpenBusy([headline, denied.replace('COM4', 'COM40')].join('\n'), 'COM4')).toBeFalse();
    expect(isSerialPortOpenBusy([headline, denied].join('\n'), 'COM40')).toBeFalse();
    expect(isSerialPortOpenBusy(headline + "\n(could not open port 'COM4': FileNotFoundError(2, 'Missing', None, 2))",
      'COM4')).toBeFalse();
  });

  it('preserves explicit open conflicts from existing uploaders', () => {
    expect(isSerialPortOpenBusy('avrdude: can\'t open device /dev/cu.usbmodem1: Resource busy',
      '/dev/cu.usbmodem1')).toBeTrue();
    expect(isSerialPortOpenBusy('Programming flash: device busy', 'COM4')).toBeFalse();
  });
});
