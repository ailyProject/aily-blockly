import { canonicalJsonStringify as json } from '@domain/project/project-data/project-data-codec.registry';
import { AbsAbiBlock, AbsAbiWorkspace, AbsProjectionContracts, AbsSyncError, ABS_SCHEMA_HEADER,
  absFieldPath, absInputPath, getAbsFieldDefinition, isAbsBlockDisabled, ABS_PROJECTION_VERSION } from './abs-state';
import { AbsSymbols } from './abs-symbols';
import { absSyntaxOptions, readableExtraState } from './abs-syntax-contracts';
import { absBranchInputs } from './abs-branch-presentation';

const identifier = (name: string) => /^[A-Za-z_]\w*$/.test(name) ? name : json(name);
const variable = (name: string) => '$' + (/^[\p{L}_][\p{L}\p{N}_]*$/u.test(name) ? name : json(name));

/** The sole canonical renderer; identity bookkeeping consumes its paths, not a second serializer. */
export function renderAbs(workspace: AbsAbiWorkspace, contracts: AbsProjectionContracts, symbols: Pick<AbsSymbols, 'project'>, projectionVersion = ABS_PROJECTION_VERSION, options: { namedArguments?: boolean } = {}) {
  // Only the immutable-baseline validator uses this historical formatting policy.
  // New exports always use current syntax; there is no caller-selectable write mode.
  const previousProjectionValidation = projectionVersion === 'abs-v2.preview.3';
  const syntax = previousProjectionValidation ? {} : absSyntaxOptions(workspace, contracts);
  const branches = (block: AbsAbiBlock) => ['abs-v2.preview.5', 'abs-v2.preview.6', 'abs-v2.preview.7', 'abs-v2.preview.8', ABS_PROJECTION_VERSION].includes(projectionVersion)
    ? absBranchInputs(block.type, syntax.argumentOrder?.(block.type, block.extraState, block.fields)) : undefined;
  const blockAtPath = new Map<string, AbsAbiBlock>();
  const symbolAtPath = new Map<string, { kind: 'variable' | 'procedure'; modelId: string }>();
  const renderedInputs = new Map<AbsAbiBlock, Set<string>>();
  const childAt = (block: AbsAbiBlock, name: string) => block.inputs?.[name]?.block ?? block.inputs?.[name]?.shadow;
  const canInline = (block: AbsAbiBlock): boolean => !block.next && Object.entries(block.inputs ?? {}).every(([name]) => {
    if (previousProjectionValidation) return false;
    const kind = syntax.argumentOrder?.(block.type, block.extraState, block.fields)?.find(arg => arg.kind !== 'field' && arg.name === name)?.kind;
    const child = childAt(block, name);
    return kind === 'valueInput' && (!child || canInline(child));
  });
  const inlineInput = (block: AbsAbiBlock, name: string) => {
    const kind = syntax.argumentOrder?.(block.type, block.extraState, block.fields)?.find(arg => arg.kind !== 'field' && arg.name === name)?.kind;
    const child = childAt(block, name);
    return kind !== 'statementInput' && !!child && canInline(child);
  };
  const field = (block: AbsAbiBlock, name: string, path: string): string => {
    const value = block.fields![name];
    const definition = getAbsFieldDefinition(contracts, block.id, name);
    if (definition?.symbol) {
      const projected = symbols.project(value, definition.symbol);
      symbolAtPath.set(absFieldPath(path, name), { kind: projected.kind, modelId: projected.modelId });
      return projected.kind === 'variable' && !previousProjectionValidation ? variable(projected.value) : json(projected.value);
    }
    if (!previousProjectionValidation && definition?.type === 'field_dropdown' && typeof value === 'string'
      && /^[A-Za-z_]\w*$/.test(value) && !['true', 'false', 'null'].includes(value)) return value;
    return json(value);
  };
  const call = (block: AbsAbiBlock, path: string): string => {
    blockAtPath.set(path, block);
    const inCall = new Set<string>();
    renderedInputs.set(block, inCall);
    const order = syntax.argumentOrder?.(block.type, block.extraState, block.fields)?.filter(arg => arg.kind !== 'statementInput');
    const branch = branches(block);
    const positional = !options.namedArguments && !branch && order && order.every(arg => arg.kind === 'field'
      ? Object.hasOwn(block.fields ?? {}, arg.name) : !childAt(block, arg.name) || inlineInput(block, arg.name))
      && Object.keys(block.fields ?? {}).every(name => order.some(arg => arg.kind === 'field' && arg.name === name));
    const inputArgument = (name: string) => {
      inCall.add(name);
      return childAt(block, name) ? call(childAt(block, name)!, absInputPath(path, name)) : 'null';
    };
    const args = positional ? order!.map(arg => arg.kind === 'field' ? field(block, arg.name, path) : inputArgument(arg.name))
      : Object.keys(block.fields ?? {}).map(name => `${identifier(name)}=${field(block, name, path)}`);
    if (!positional) for (const name of Object.keys(block.inputs ?? {})) {
      if (!branch && inlineInput(block, name)) args.push(`${identifier(name)}=${inputArgument(name)}`);
    }
    const protection = Object.fromEntries(['deletable', 'movable', 'editable']
      .filter(key => block[key] === false).map(key => [key, false]));
    return `${block.type}(${args.join(', ')})`
      + (Object.hasOwn(block, 'extraState') ? ` @extra:${json(projectionVersion === ABS_PROJECTION_VERSION ? readableExtraState(block, contracts) : block.extraState)}` : '')
      + (isAbsBlockDisabled(block) ? ' @disabled' : '')
      + (['abs-v2.preview.6', 'abs-v2.preview.7', 'abs-v2.preview.8', ABS_PROJECTION_VERSION].includes(projectionVersion) && Object.keys(protection).length ? ` @protect:${json(protection)}` : '');
  };
  const lines = [ABS_SCHEMA_HEADER, '# Project Data Schema: 1 (external-only)', ''];
  type RenderTask = { block: AbsAbiBlock; path: string; depth: number; chain?: boolean } | { line: string };
  const pending: RenderTask[] = workspace.blocks.blocks.map((block, index) => ({ block, path: `/blocks/${index}`, depth: 0 })).reverse();
  while (pending.length) {
    const task = pending.pop()!;
    if ('line' in task) { lines.push(task.line); continue; }
    const { block, path, depth, chain = false } = task;
    const indent = '    '.repeat(depth);
    lines.push(indent + call(block, path));
    const children: RenderTask[] = [];
    const statements = syntax.argumentOrder?.(block.type, block.extraState, block.fields)?.filter(arg => arg.kind === 'statementInput');
    const branch = branches(block);
    const names = [...new Set([...(branch ?? []), ...Object.keys(block.inputs ?? {})])]
      .filter(name => Object.hasOwn(block.inputs ?? {}, name));
    for (const name of names) {
      const child = childAt(block, name);
      if (renderedInputs.get(block)?.has(name)) continue;
      if (name === 'next') throw new AbsSyncError('ABS_INPUT_UNSUPPORTED', 'The input name next conflicts with @next.');
      if (branch && child && inlineInput(block, name)) {
        children.push({ line: `${indent}    @${identifier(name)}: ${call(child, absInputPath(path, name))}` });
        continue;
      }
      const implicit = !branch && child && statements?.length === 1 && statements[0].name === name
        && !contracts.explicitStatementInputs?.[block.id];
      if (!implicit) children.push({ line: `${indent}    @${identifier(name)}:` });
      if (child) children.push({ block: child, path: absInputPath(path, name), depth: depth + (implicit ? 1 : 2), chain: statements?.some(arg => arg.name === name) });
    }
    if (block.next?.block) {
      if (!chain) children.push({ line: `${indent}    @next:` });
      children.push({ block: block.next.block, path: `${path}/next`, depth: depth + (chain ? 0 : 2), chain });
    }
    pending.push(...children.reverse());
  }
  return { abs: lines.join('\n'), blockAtPath, symbolAtPath };
}
