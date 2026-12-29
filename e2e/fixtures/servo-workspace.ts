import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const { runDependencyWorker } = require('../../electron/library-dependencies');

function chain(...blocks: any[]) {
  return blocks.reduceRight((next, block) => next ? { ...block, next: { block: next } } : block, undefined);
}
const number = (NUM: number) => ({ block: { type: 'math_number', fields: { NUM } } });
const delay = (NUM: number) => ({ type: 'time_delay', inputs: { DELAY_TIME: { shadow: number(NUM).block } } });
const servo = (pin: number, angle?: number) => ({
  type: 'servo_write', fields: { PIN: String(pin) },
  inputs: { ANGLE: {
    shadow: { type: 'servo_angle', fields: { ANGLE: angle ?? 90 } },
    ...(angle === undefined && { block: { type: 'variables_get', fields: { VAR: { id: 'counter' } } } }),
  } },
});
function sweep(up: boolean) {
  return { type: 'controls_for', fields: { VAR: { id: 'counter' } }, inputs: {
    FROM: number(up ? 0 : 180), TO: number(up ? 180 : 0), BY: number(up ? 1 : -1),
    DO: { block: chain(servo(0), delay(10)) },
  } };
}
export const repeat = { type: 'controls_repeat', id: 'repeat', x: 570, y: 240, fields: { TIMES: 10 },
  inputs: { DO: { block: chain(sweep(true), delay(5000), sweep(false), delay(5000)) } } };
export const voice = (TEXT: string) => ({ type: 'chipintelli_audio_play_voice',
  inputs: { VOICE_ID: { shadow: { type: 'chipintelli_audio_voice', fields: { TEXT } } } } });

export async function createEditProject(project: string, board: string, role?: 'source' | 'target' | 'missing') {
  await mkdir(project, { recursive: true });
  const pkg = JSON.parse(await readFile(path.join(board, 'template/package.json'), 'utf8'));
  const dependencies = { ...pkg.dependencies, '@aily-project/lib-servo': '1.0.0' };
  const registry = process.env['AILY_E2E_REGISTRY'] || 'https://registry.yiyu.pro';
  const options = { registry, '@aily-project:registry': registry };
  const libraries = process.env['AILY_E2E_LIBRARIES'];
  if (role) {
    dependencies['@aily-project/lib-core-functions'] = '1.0.1';
    if (libraries) {
      await cp(path.join(libraries, 'core-functions'), path.join(project, 'local-libraries/core-functions'), { recursive: true });
      dependencies['@aily-project/lib-core-functions'] = 'file:local-libraries/core-functions';
    }
  }
  if (role === 'missing') delete dependencies['@aily-project/lib-servo'];
  else if (libraries) {
    await cp(path.join(libraries, 'servo'), path.join(project, 'local-libraries/servo'), { recursive: true });
    dependencies['@aily-project/lib-servo'] = 'file:local-libraries/servo';
  }
  await writeFile(path.join(project, 'package.json'), JSON.stringify({ ...pkg, name: role || 'edit-save', devmode: 'arduino', dependencies }));
  const setup = role ? delay(role === 'source' ? 137 : 263) : chain({ type: 'chipintelli_asr_init' }, { type: 'chipintelli_asr_set_wake_word', fields: { WAKE_WORD: '哈吉米' } },
    { type: 'chipintelli_audio_init' }, { type: 'chipintelli_audio_set_volume', inputs: { VOLUME: { shadow: number(60).block } } },
    { type: 'chipintelli_audio_voice_settings' }, servo(0, 60), servo(1, 0), servo(2, 80), servo(3, 80), voice('你好，机械小狗已准备完毕'));
  let id = 0;
  await writeFile(path.join(project, 'project.abi'), JSON.stringify({
    variables: role ? undefined : [{ name: 'i', id: 'counter', type: '' }],
    blocks: { languageVersion: 0, blocks: [
      { type: 'arduino_global', id: 'global', x: 35, y: 30 },
      { type: 'arduino_setup', id: 'setup', x: 35, y: 115, inputs: { ARDUINO_SETUP: { block: setup } } },
      { type: 'arduino_loop', id: 'loop', x: 35, y: 530, inputs: role ? undefined : { ARDUINO_LOOP: { block: chain(sweep(true), sweep(false)) } } },
    ] },
  }, (_, item) => item?.type && !item.id ? { ...item, id: 'seed-' + ++id } : item));
  await runDependencyWorker(project, { save: true, options });
  await runDependencyWorker(project, { options });
}
