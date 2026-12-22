import type { NativeCandidateRequest } from './blockly-native-candidate-protocol';
import { sha256Hex } from '../../../utils/crypto.utils';
import { indexAbsAbi } from '../../../integrations/blockly/abs/abs-abi-index';
import { readAbsSyntax } from '../../../integrations/blockly/abs/abs-syntax';
import { walkAbsRawSyntax } from '../../../integrations/blockly/abs/abs-syntax-binding';

// Reviewed Arduino core replay sources (LF, after the host compatibility
// adapter). Eligibility concerns SVG dependencies only. All scripts still
// execute inside the opaque realm with the same task and effect checks.
const coreSources = new Set([
  '81645a3b731eb1da1cf1f1c45b04b1f5704f89321c19d0e29bd389f866bc2e06', // IO
  'df060ce17d459a9bd082290409d457370a27b2739434c454920586a15aaad0c2', // logic
  'dcc59ad9d230e15371802e4b51dd10c078facbab095539573e4b6f8cca94addd', // loop
  '5a94c4c44a58579fd7bfb79512dca75058b18efa547e2719adc86019e9de4a24', // math
  '06379d935f807a4f825ac8a9e0718220f38c39137be3fd0ad4eca7243eefe3c8', // serial
  'c001b6de3ac539a0fe2c9dc317390b40ccff26ea6dfc69eb994e7eb28c9bc439', // text
  'd7e06f9325851a1a540cbd377069c52d9364dc76f7c4c482dcc18a4117392c3b', // time
  '417afffc628fffc1b2d1c2a03cc6433a091c9e671ec072487924b3bc1141e832', // variables
]);
const coreFields = new Set(['input_value', 'input_statement', 'input_dummy', 'field_number', 'field_dropdown', 'field_input', 'field_variable']);
const coreRenderers = new Set(['geras', 'thrasos', 'zelos', 'aily-thrasos', 'aily-zelos']);
const coreExtensions = new Set(['parent_tooltip_when_inline', 'contextMenu_variableSetterGetter', 'text_quotes',
  'controls_if_tooltip', 'controls_whileUntil_tooltip', 'logic_op_tooltip', 'math_op_tooltip', 'math_single_tooltip',
  'math_trig_tooltip', 'serial_begin_custom_port', 'serial_print_custom_port', 'serial_println_custom_port']);

function dataOnly(definition: Record<string, any>): boolean {
  if (definition['mutator'] !== undefined && definition['mutator'] !== 'controls_if_mutator') return false;
  if (definition['extensions'] !== undefined && (!Array.isArray(definition['extensions'])
    || !definition['extensions'].every(name => coreExtensions.has(name)))) return false;
  for (const [key, args] of Object.entries(definition)) {
    if (!/^args\d+$/.test(key)) continue;
    if (!Array.isArray(args) || !args.every(arg => coreFields.has(arg?.type) && !arg.alt
      && (arg.type !== 'field_dropdown' || Array.isArray(arg.options)
        && arg.options.every(item => item === 'separator' || Array.isArray(item) && typeof item[0] === 'string')))) return false;
  }
  return true;
}

/** Decide before the first library script executes. Unknown code, graphical
 * fields, placement and inspection always retain the complete SVG lifecycle. */
export async function supportsNativeCoreWorkspace(request: NativeCandidateRequest): Promise<boolean> {
  if (request.inspect || request.values?.length || request.hostCalls?.length || request.creations?.length
    || request.verify?.newRootIds?.length || request.graphics?.rtl || !globalThis.crypto?.subtle
    || request.graphics && !coreRenderers.has(request.graphics.renderer)) return false;
  const definitions = new Map<string, boolean>();
  let arduino = false, size = 0;
  for (const step of request.steps) {
    if (step.kind === 'context' && step.mode) {
      if (step.mode !== 'arduino') return false;
      arduino = true;
    }
    if (step.kind === 'definitions') for (const definition of step.definitions) {
      if (definitions.has(definition['type'])) return false;
      definitions.set(definition['type'], dataOnly(definition));
    }
  }
  if (!arduino) return false;
  if (request.verify) {
    for (const block of indexAbsAbi(request.verify.state).values()) {
      if (!definitions.get(block.type) || block['icons'] || block['collapsed'] || block['comment']) return false;
      size++;
    }
  } else if (request.abs !== undefined) {
    // Shorthand can produce literal/variable instances without a source call.
    for (const type of ['math_number', 'logic_boolean', 'text', 'variables_get']) if (definitions.get(type) === false) return false;
    for (const { node } of walkAbsRawSyntax(readAbsSyntax(request.abs))) {
      if (!definitions.get(node.type) || node.comment || node.shadowFields) return false;
      size++;
    }
  }
  if (size < 1000) return false;
  try {
    for (const step of request.steps) if (step.kind === 'script') {
      if (!coreSources.has(await sha256Hex(step.source.replace(/\r\n/g, '\n')))) return false;
    }
  } catch { return false; } // An unavailable digest cannot authorize a change in lifecycle.
  return true;
}
