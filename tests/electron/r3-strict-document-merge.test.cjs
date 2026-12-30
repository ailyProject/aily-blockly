const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { before, test } = require('node:test');
const { buildSync } = require('esbuild');
const { createHash } = require('node:crypto');

const repo = path.resolve(__dirname, '../..');
const output = path.join(
  repo,
  'tests/test-results',
  `r3-strict-merge-${Date.now()}`,
);
let kernel;
const clone = (value) => structuredClone(value);
const block = (id, value = 1, rest = {}) => ({
  type: 'merge_test',
  id,
  fields: { VALUE: value },
  ...rest,
});
const workspace = (...blocks) => ({ blocks: { languageVersion: 0, blocks } });
const document = (
  one = workspace(block('a')),
  two = workspace(block('b')),
) => ({
  schemaVersion: 3,
  activePageId: 'one',
  openedPageIds: ['one', 'two'],
  pages: [
    { id: 'one', title: 'One', content: one },
    { id: 'two', title: 'Two', content: two },
  ],
  sharedModel: { variables: [], procedureBlocks: [] },
  extension: { opaque: ['retain'] },
});
const root = (value, id) => value.blocks.blocks.find((item) => item.id === id);
const conflict = (callback) =>
  assert.throws(callback, { code: 'ABS_DOCUMENT_MERGE_CONFLICT' });
const historyConflict = (callback) =>
  assert.throws(callback, { code: 'ABS_HISTORY_DOCUMENT_CONFLICT' });

before(() => {
  fs.mkdirSync(output, { recursive: true });
  const files = [
    'abs-request-merge.ts',
    'abs-history-document.ts',
    'abs-strict-document-merge.ts',
    'abs-merge-review.ts',
    'abs-json.ts',
    'abs-conflict-values.ts',
    'abs-diagnostics.ts',
  ];
  const snapshot = Object.fromEntries(
    files.map((name) => {
      const bytes = fs.readFileSync(
        path.join(repo, 'src/app/integrations/blockly/abs', name),
      );
      fs.writeFileSync(path.join(output, name), bytes, { flag: 'wx' });
      return [name, createHash('sha256').update(bytes).digest('hex')];
    }),
  );
  fs.writeFileSync(
    path.join(output, 'source-snapshot.json'),
    JSON.stringify(snapshot, null, 2),
  );
  const bundle = path.join(output, 'kernel.cjs');
  buildSync({
    absWorkingDir: repo,
    stdin: {
      contents: files
        .map(
          (name) =>
            `export * from './src/app/integrations/blockly/abs/${name}';`,
        )
        .join('\n'),
      resolveDir: repo,
      sourcefile: 'r3-merge-entry.ts',
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    outfile: bundle,
    alias: {
      '@domain/project/project-data/public-api': path.join(
        __dirname,
        'fixtures/r0-publication-domain-exports.ts',
      ),
    },
    logLevel: 'silent',
  });
  kernel = require(bundle);
  console.log(`R3_ARTIFACTS ${output}`);
});

test('different values for the same stable-ID field conflict instead of target winning', () => {
  const base = workspace(block('a', 1)),
    current = workspace(block('a', 2)),
    target = workspace(block('a', 3));
  conflict(() => kernel.mergeAbsRequestWorkspace(base, current, target));
  assert.equal(root(current, 'a').fields.VALUE, 2);
  assert.equal(root(target, 'a').fields.VALUE, 3);
});

function diagnostic(base, current, target, resolutions = []) {
  let failure;
  assert.throws(
    () => kernel.mergeAbsStrictDocument(base, current, target, { resolutions }),
    (error) => {
      failure = error;
      return error.code === 'ABS_DOCUMENT_MERGE_CONFLICT';
    },
  );
  return failure.diagnostic;
}
const resolve = (versions, ...resolutions) =>
  kernel.mergeAbsStrictDocument(...versions, { resolutions });
const choose = ({ field, reason }, choice) => ({ field, reason, choice });
const present = (value) => ({ present: true, value });

test('field choices select only one conflicting value and retain the other edits on both sides', () => {
  const base = workspace(block('a~/b')),
    current = clone(base),
    target = clone(base);
  root(current, 'a~/b').fields = {
    VALUE: 0,
    OTHER: 'canvas',
    ONLY_CURRENT: false,
  };
  root(target, 'a~/b').fields = {
    VALUE: null,
    OTHER: 'agent',
    ONLY_TARGET: 'ok',
  };
  const versions = [base, current, target],
    original = clone(versions);
  const first = diagnostic(...versions);
  assert.equal(first.choiceAvailable, true);
  assert.match(first.field, /^\/nodes\/a~0~1b\/value\/fields\//);
  const left = choose(first, 'current');
  const second = diagnostic(...versions, [left]);
  const value = first.field.endsWith('VALUE') ? first : second;
  const other = value === first ? second : first;
  assert.deepEqual(value.conflictValues, {
    base: present(1),
    current: present(0),
    target: present(null),
  });
  assert.deepEqual(other.conflictValues, {
    base: { present: false },
    current: present('canvas'),
    target: present('agent'),
  });
  const result = resolve(
    versions,
    choose(value, 'current'),
    choose(other, 'target'),
  );
  assert.deepEqual(root(result, 'a~/b').fields, {
    VALUE: 0,
    OTHER: 'agent',
    ONLY_CURRENT: false,
    ONLY_TARGET: 'ok',
  });
  assert.deepEqual(versions, original);
});

test('missing field is different from null and choices do not inject a value', () => {
  const versions = [
    workspace(block('a')),
    workspace(block('a', null)),
    workspace(block('a', 1, { fields: {} })),
  ];
  const d = diagnostic(...versions);
  assert.deepEqual(d.conflictValues, {
    base: present(1),
    current: present(null),
    target: { present: false },
  });
  assert.deepEqual(root(resolve(versions, choose(d, 'current')), 'a').fields, {
    VALUE: null,
  });
  assert.deepEqual(
    root(resolve(versions, choose(d, 'target')), 'a').fields,
    {},
  );
});

test('mismatched, duplicate, stale or injected choices fail closed', () => {
  const versions = [1, 2, 3].map((n) => workspace(block('a', n)));
  const choice = choose(diagnostic(...versions), 'target');
  const stale = { code: 'ABS_MERGE_RESOLUTION_STALE' };
  for (const options of [
    [choice, choice],
    [{ ...choice, reason: 'stale' }],
    [{ ...choice, field: '/stale' }],
    [choice, { ...choice, field: '/extra' }],
    [{ ...choice, value: 7 }],
    [{ ...choice, choice: 'arbitrary' }],
    [null],
  ]) {
    assert.throws(() => resolve(versions, ...options), stale);
  }
  assert.throws(
    () => resolve([versions[0], versions[0], versions[2]], choice),
    stale,
  );
});

test('connection choices discard only independent replacement subtrees, never leaving loose blocks', () => {
  const make = (id, change) =>
    workspace(
      block('p', 0, {
        inputs: {
          VALUE: {
            block: block(id, 0, { next: { block: block(id + '-child') } }),
          },
        },
        ...change,
      }),
    );
  const versions = [
    make('old'),
    make('user', { comment: 'retain' }),
    make('agent', { disabled: true }),
  ];
  const saved = clone(versions),
    d = diagnostic(...versions);
  assert.equal(d.field, '/nodes/p/value/inputs/VALUE/block');
  assert.equal(d.choiceAvailable, true);
  assert.deepEqual(d.conflictValues, {
    base: present('old'),
    current: present('user'),
    target: present('agent'),
  });
  for (const [choice, id] of [
    ['current', 'user'],
    ['target', 'agent'],
  ]) {
    assert.deepEqual(
      resolve(versions, choose(d, choice)),
      make(id, { comment: 'retain', disabled: true }),
    );
  }
  assert.deepEqual(versions, saved);
});

test('competing next inserts keep one common tail with its independent field edits', () => {
  const make = (id) => {
    const tail = block(
      'tail',
      id === 'user' ? 42 : 1,
      id === 'agent' ? { comment: 'ok' } : {},
    );
    return workspace(
      block('head', 0, {
        next: { block: id ? block(id, 2, { next: { block: tail } }) : tail },
      }),
    );
  };
  const versions = [make(), make('user'), make('agent')],
    d = diagnostic(...versions);
  assert.equal(d.field, '/nodes/head/value/next/block');
  for (const [choice, winner] of [
    ['current', 'user'],
    ['target', 'agent'],
  ]) {
    const result = resolve(versions, choose(d, choice));
    const insert = root(result, 'head').next.block;
    assert.equal(insert.id, winner);
    assert.deepEqual(insert.next.block, block('tail', 42, { comment: 'ok' }));
  }
});

function reviewFixture(count) {
  const make = (side) => document(workspace(...Array.from({ length: count }, (_, i) => {
    const tail = block('tail' + i, side === 'live' ? 41 : 1);
    const next = side ? block(side + i, 5, { next: { block: tail } }) : tail;
    return block('head' + i, 0, { next: { block: next } });
  })));
  const versions = [make(), make('live'), make('candidate')];
  const version = 'sha256:' + '1'.repeat(64);
  const request = { workingCandidate: { version: 1, id: 'draft', revisionHash: '2'.repeat(64) } };
  const program = { pageId: 'one', text: 'draft', retained: [], removed: [], retired: [] };
  const run = (choices = [], options = {}) => {
    const evidence = {
      base: { document: JSON.stringify(versions[0]) },
      ...(choices.length && { review: { workingVersion: version, choices } }),
    };
    return kernel.mergeWithReview({ evidence }, options.request ?? request,
      () => options.program ?? program, async () => options.version ?? version,
      (reviewed = []) => kernel.mergeAbsStrictDocument(...versions, {
        collectConflicts: true,
        resolutions: reviewed.map(({ field, reason, choice }) => ({ field, reason, choice })),
      }));
  };
  const inspect = async (choices = []) => {
    let diagnostic;
    await assert.rejects(run(choices), (error) => {
      const wire = kernel.serializeAbsFailure(error);
      assert.deepEqual(kernel.serializeAbsFailure(kernel.restoreAbsFailure(wire)), wire);
      diagnostic = wire.diagnostic;
      return error.code === 'ABS_DOCUMENT_MERGE_CONFLICT';
    });
    return diagnostic;
  };
  return { versions, version, request, program, run, inspect };
}

const decision = ({ field, reason, resolutionKey }, choice = 'target') => ({ field, reason, resolutionKey, choice });

function removalFixture({ input, tail, disabled, replace = true }) {
  const fixture = reviewFixture(0);
  const make = (side) => {
    const continuation = tail ? block('tail', side === 'live' ? 45 : 1,
      side === 'target' ? { comment: 'retain' } : {}) : undefined;
    const id = side === 'target' ? (replace ? 'new' : undefined)
      : side === 'live' && !disabled ? undefined : 'old';
    const child = id ? block(id, 1, {
      inputs: { TEXT: { block: block(id + '-text') } },
      ...(side === 'live' && { disabledReasons: ['MANUALLY_DISABLED'] }),
      ...(continuation && { next: { block: continuation } }),
    }) : continuation;
    const slot = child ? { block: child } : undefined;
    return document(workspace(block('parent', side === 'live' ? 12 : 1, {
      ...(side === 'target' && { comment: 'other edit' }),
      ...(slot && (input ? { inputs: { 'DO/~': slot } } : { next: slot })),
    })));
  };
  fixture.versions.splice(0, 3, ...['base', 'live', 'target'].map(make));
  const head = doc => root(doc.pages[0].content, 'parent');
  const branch = doc => (input ? head(doc).inputs?.['DO/~'] : head(doc).next)?.block;
  return { ...fixture, head, branch };
}

for (const input of [false, true]) {
  for (const tail of [false, true]) {
    const label = (input ? 'input' : 'next') + (tail ? ' with a shared continuation' : ' at end');
    for (const disabled of [false, true]) {
      test(label + (disabled ? ' reviews a replacement after a manual disable' : ' reviews an insertion after removal'), async () => {
        const { inspect, run, versions, head, branch } = removalFixture({ input, tail, disabled });
        const original = clone(versions);
        const review = await inspect();
        assert.equal(review.field, '/nodes/parent/value/' + (input ? 'inputs/DO~1~0' : 'next') + '/block');
        assert.equal(review.choiceAvailable, true);
        assert.deepEqual(review.conflictValues, {
          base: present(disabled ? { block: 'old', manualDisabled: false } : { block: 'old' }),
          current: disabled ? present({ block: 'old', manualDisabled: true }) : { present: false },
          target: present({ block: 'new' }),
        });
        for (const side of ['current', 'target']) {
          const result = await run([decision(review, side)]);
          assert.equal(head(result).fields.VALUE, 12);
          assert.equal(head(result).comment, 'other edit');
          const kept = branch(result);
          const id = side === 'target' ? 'new' : disabled ? 'old' : undefined;
          if (id) {
            assert.equal(kept.id, id);
            assert.equal(kept.inputs.TEXT.block.id, id + '-text');
            assert.deepEqual(kept.disabledReasons, id === 'old' ? ['MANUALLY_DISABLED'] : undefined);
          }
          assert.deepEqual(id ? kept.next?.block : kept, tail ? block('tail', 45, { comment: 'retain' }) : undefined);
        }
        await assert.rejects(run([decision(review)], { version: 'sha256:' + '9'.repeat(64) }), { code: 'ABS_MERGE_RESOLUTION_STALE' });
        assert.deepEqual(versions, original);
      });
    }

    test(label + ' keeps or removes only the toggled segment on a pure deletion', async () => {
      const { inspect, run, branch } = removalFixture({ input, tail, disabled: true, replace: false });
      const review = await inspect();
      assert.deepEqual(review.conflictValues.target, { present: false });
      const live = branch(await run([decision(review, 'current')]));
      assert.equal(live.id, 'old');
      assert.deepEqual(live.disabledReasons, ['MANUALLY_DISABLED']);
      const removed = branch(await run([decision(review)]));
      assert.deepEqual(removed, tail ? block('tail', 45, { comment: 'retain' }) : undefined);
    });
  }
}

for (const disabled of [false, true]) {
  test('an unchanged input subtree follows only its selected parent after ' + (disabled ? 'disable' : 'removal'), async () => {
    for (const prefix of [false, true]) {
      const { inspect, run, head, branch, versions } = removalFixture({ input: prefix, tail: prefix, disabled });
      const shared = {
        X: { block: block('x', 16) },
        Y: { block: block('expression', 1, { inputs: { N: { block: block('n', 232) } } }), shadow: block('default') },
      };
      for (const doc of versions) {
        const child = branch(doc);
        if (child && child.id !== 'tail') Object.assign(child.inputs, clone(shared));
      }
      if (prefix) head(versions[2]).inputs['DO/~'].block =
        block('style', 1, { type: 'other_type', next: { block: branch(versions[2]) } });
      const original = clone(versions);
      const review = await inspect();
      assert.equal(review.choiceAvailable, true);
      assert.equal(review.conflictValues.target.value.block, prefix ? 'style' : 'new');
      for (const side of ['current', 'target']) {
        const merged = await run([decision(review, side)]);
        const expected = clone(versions[side === 'current' ? 1 : 2]);
        head(expected).fields.VALUE = 12;
        head(expected).comment = 'other edit';
        if (prefix) {
          let end = branch(expected);
          while (end.next) end = end.next.block;
          assert.equal(end.id, 'tail');
          end.fields.VALUE = 45;
          end.comment = 'retain';
        }
        assert.deepEqual(merged, expected);
      }
      assert.deepEqual(versions, original);
    }
  });
}

function removalWithStyles() {
  const f = removalFixture({ tail: true });
  const [base, , target] = f.versions;
  const old = f.branch(base), proposed = f.branch(target);
  for (const owner of [old, proposed]) owner.inputs.X = { block: block('x', 10) };
  const style = block('style', 1, { type: 'style', next: { block: old }, inputs: { SIZE: { block: block('size', 2) } } });
  f.head(base).next.block = block('font', 1, { type: 'font', next: { block: style } });
  return { ...f, old, style, proposed };
}

test('an unchanged input of the third deleted statement is retained only by its unique replacement before the common tail', async () => {
  const { inspect, run, branch, proposed } = removalWithStyles();
  const review = await inspect();
  assert.deepEqual(review.conflictValues.base, present({ block: 'font' }));
  assert.deepEqual(review.conflictValues.target, present({ block: 'new' }));
  const tail = block('tail', 45, { comment: 'retain' });
  assert.deepEqual(branch(await run([decision(review, 'current')])), tail);
  assert.deepEqual(branch(await run([decision(review, 'target')])), { ...proposed, next: { block: tail } });
});

test('ambiguous old owners, a moved statement and reused inputs beyond the shared tail never receive a removal choice', async () => {
  for (const modify of [
    ({ style, old }) => { style.type = old.type; },
    ({ old, proposed }) => { proposed.id = old.id; },
    ({ proposed }) => { proposed.next.block.next = { block: block('other', 1, { inputs: proposed.inputs }) }; delete proposed.inputs; },
    ({ old, versions }) => { versions[2].pages[1].content.blocks.blocks.push(block(old.id)); },
  ]) {
    const f = removalWithStyles();
    modify(f);
    assert.equal((await f.inspect()).choiceAvailable, undefined, modify.toString());
  }
});

test('input identity reuse requires a unique same-type replacement, the same slot and an intact unprotected tree', async () => {
  for (const change of [
    (owner, input) => { input.block.fields.VALUE++; },
    (owner, input) => { input.block.inputs.N.block.fields.VALUE++; },
    (owner, input) => { input.block.inputs.N.block.id = 'new-number'; },
    (owner, input) => { input.extraState = 'moved'; },
    (owner, input) => { owner.inputs.Z = input; delete owner.inputs.Y; },
    (owner, input) => { input.shadow = input.block; delete input.block; },
    owner => { owner.type = 'other_type'; },
    owner => { owner.next = { block: block('other') }; },
    (owner, input, docs) => { docs[1].pages[1].content.blocks.blocks.push(clone(input.block)); },
    ...['deletable', 'movable', 'editable'].map(flag => (owner, input, docs, branch) => {
      for (const doc of [docs[0], docs[2]]) branch(doc).inputs.Y.block.inputs.N.block[flag] = false;
    }),
  ]) {
    const { inspect, branch, versions } = removalFixture({});
    for (const doc of [versions[0], versions[2]])
      branch(doc).inputs.Y = { block: block('expression', 1, { inputs: { N: { block: block('number') } } }) };
    const owner = branch(versions[2]);
    change(owner, owner.inputs.Y, versions, branch);
    assert.equal((await inspect()).choiceAvailable, undefined, change.toString());
  }
});

test('only a deletable branch with an isolated toggle can receive a removal choice', async () => {
  for (const change of [
    old => { old.fields.VALUE = 234; },
    old => { old.inputs.TEXT.block.fields.VALUE = 'user'; },
    old => { old.disabledReasons.push('LIBRARY_REASON'); },
    old => { old.deletable = false; },
    (old, proposed) => { proposed.inputs.TEXT.block.deletable = false; },
    (old, proposed) => { proposed.inputs.TEXT.block = block('old-text', 99); },
    (old, proposed) => { proposed.inputs.TEXT.block = proposed.next.block; delete proposed.next; },
    (old, proposed, parent) => { parent.next.extraState = 'changed'; },
  ]) {
    const { inspect, run, head, branch, versions } = removalFixture({ disabled: true, tail: true });
    const reviewed = decision(await inspect());
    change(branch(versions[1]), branch(versions[2]), head(versions[1]));
    const conflict = await inspect();
    assert.equal(conflict.choiceAvailable, undefined);
    await assert.rejects(run([reviewed]), { code: 'ABS_MERGE_RESOLUTION_STALE' });
  }
});

test('a manually disconnected branch retained elsewhere does not count as a deletion', async () => {
  const { inspect, branch, versions } = removalFixture({ input: true });
  versions[1].pages[1].content.blocks.blocks.push(clone(branch(versions[0])));
  assert.equal((await inspect()).choiceAvailable, undefined);
});

test('the removal choice distinguishes a manual re-enable from an untouched branch and preserves the input shadow', async () => {
  const { inspect, run, head, branch, versions } = removalFixture({ input: true, disabled: true });
  for (const doc of versions) head(doc).inputs['DO/~'].shadow = block('fallback');
  branch(versions[0]).enabled = false;
  delete branch(versions[1]).disabledReasons;
  const reviewed = await inspect();
  assert.deepEqual(reviewed.conflictValues.current, present({ block: 'old', manualDisabled: false }));
  for (const side of ['target', 'current']) {
    const selected = await run([decision(reviewed, side)]);
    assert.equal(branch(selected).id, side === 'target' ? 'new' : 'old');
    assert.deepEqual(head(selected).inputs['DO/~'].shadow, block('fallback'));
  }
  delete branch(versions[0]).enabled;
  assert.equal(branch(await run()).id, 'new');
});

test('an independent conflict on a shared continuation stays reviewable after selecting a replacement', async () => {
  const { inspect, run, branch, versions } = removalFixture({ tail: true });
  branch(versions[2]).next.block.fields.VALUE = 223;
  const first = await inspect();
  assert.equal(first.conflicts.length, 2);
  const insert = decision(first, 'target');
  const other = await inspect([insert]);
  assert.equal(other.field, '/nodes/tail/value/fields/VALUE');
  const result = await run([insert, decision(other, 'current')]);
  assert.equal(branch(result).id, 'new');
  assert.equal(branch(result).next.block.fields.VALUE, 45);
});

test('native review collects independent connections in bounded batches and keeps shared continuations', async () => {
  const { versions, version, run, inspect } = reviewFixture(21);
  const original = clone(versions);
  const first = await inspect();
  assert.equal(first.workingVersion, version);
  assert.equal(first.conflicts.length, 16);
  const { conflicts, workingVersion, ...top } = first;
  assert.deepEqual(top, conflicts[0]);
  assert.deepEqual(await inspect(), first);
  const choices = conflicts.map((item, i) => decision(item, i % 2 ? 'target' : 'current'));
  const next = await inspect(choices);
  assert.equal(next.conflicts.length, 5);
  choices.push(...next.conflicts.map(item => decision(item)));
  assert.equal(new Set(choices.map(item => item.resolutionKey)).size, 21);
  assert.ok(kernel.validMergeReview({ workingVersion, choices }));
  const merged = await run(choices);
  for (const { field, choice } of choices) {
    const id = field.split('/')[2];
    const insert = root(merged.pages[0].content, id).next.block;
    assert.equal(insert.id, (choice === 'target' ? 'candidate' : 'live') + id.slice(4));
    assert.equal(insert.next.block.fields.VALUE, 41);
  }
  assert.deepEqual(versions, original);
  choices[0].choice = 'target';
  await assert.rejects(run(choices), { code: 'ABS_MERGE_RESOLUTION_STALE' });
});

test('a prefix can be reviewed again, one key at a time, without accepting unreviewed choices', async () => {
  const { inspect, run, versions, version, program, request } = reviewFixture(3);
  const first = await inspect();
  const one = decision(first, 'current');
  const second = await inspect([one]);
  assert.equal(second.field, first.conflicts[1].field);
  assert.notEqual(second.resolutionKey, first.conflicts[1].resolutionKey);
  const prefix = [one, decision(second)];
  const third = await inspect(prefix);
  const decisions = [...prefix, decision(third)];
  const merged = await run(decisions);
  assert.equal(root(merged.pages[0].content, 'head2').next.block.id, 'live2');
  const stale = { code: 'ABS_MERGE_RESOLUTION_STALE' };
  for (const invalid of [
    decisions.slice(1), [...decisions].reverse(), [one, one],
    [{ ...one, field: third.field }], [{ ...one, resolutionKey: 'sha256:' + 'a'.repeat(64) }],
    [{ ...one, choice: 'target' }, ...decisions.slice(1)],
    [{ ...one, choice: 'all' }], [{ ...one, inject: 'replacement' }],
  ]) await assert.rejects(run(invalid), stale);
  await assert.rejects(run(decisions, { version: 'sha256:' + 'b'.repeat(64) }), stale);
  await assert.rejects(run(decisions, { request: { ...request, workingCandidate: { ...request.workingCandidate, id: 'another' } } }), stale);
  await assert.rejects(run(decisions, { program: { ...program, text: 'changed' } }), stale);
  const hash = text => 'sha256:' + createHash('sha256').update(text).digest('hex');
  const legacy = (item, prior) => decision({ ...item, resolutionKey: hash(kernel.absJson({
    version, ref: request.workingCandidate, variables: [], root: hash(kernel.absJson([JSON.stringify(versions[0]), program])),
    field: item.field, reason: item.reason, prior,
  })) });
  const old = [legacy(first, [])];
  old.push(legacy(second, old));
  const remainder = await inspect(old);
  await run([...old, decision(remainder)]);
  versions[0].metadata = 'different base';
  await assert.rejects(run(decisions), stale);
});

test('mixed field and connection review redacts secrets and never authorizes protected branches', async () => {
  const { versions, run, inspect } = reviewFixture(2);
  for (const [i, doc] of versions.entries()) {
    root(doc.pages[1].content, 'b').fields = { VALUE: i, PASSWORD: 'hidden-' + i };
  }
  const first = await inspect();
  assert.equal(first.conflicts.length, 4);
  assert.doesNotMatch(JSON.stringify(first), /hidden-/);
  const choices = first.conflicts.map(item => decision(item, item.field.endsWith('/PASSWORD') ? 'current' : 'target'));
  const merged = await run(choices);
  assert.deepEqual(root(merged.pages[1].content, 'b').fields, { VALUE: 2, PASSWORD: 'hidden-1' });
  root(versions[1].pages[0].content, 'head1').next.block.deletable = false;
  await assert.rejects(run(choices), { code: 'ABS_MERGE_RESOLUTION_STALE' });
  const blocked = await inspect();
  assert.ok(!blocked.conflicts?.some(item => item.field === '/nodes/head1/value/next/block'));
  const after = await inspect(blocked.conflicts.map(item => decision(item)));
  assert.equal(after.choiceAvailable, undefined);
  assert.equal(after.resolutionKey, undefined);
});

test('merge batches drop malformed or conflicting keys and never expose unrelated callback fields', async () => {
  const { inspect } = reviewFixture(2);
  const original = await inspect();
  const wire = conflicts => kernel.serializeAbsFailure({ code: 'ABS_DOCUMENT_MERGE_CONFLICT',
    diagnostic: { ...original, conflicts } }).diagnostic;
  const [a, b] = original.conflicts;
  assert.deepEqual(wire([a, { ...b, payload: 'not allowed' }]), original);
  for (const invalid of [[a, a], [b, a], [a, { ...b, resolutionKey: 'bad' }], [a, { ...b, choiceAvailable: false }],
    [a, { ...b, conflictValues: {} }], [a, { ...b, field: '/' + 'x'.repeat(256) }], Array(17).fill(a)]) {
    assert.equal(wire(invalid).conflicts, undefined);
  }
});

test('a formerly empty input can select one new child, retaining its identity', () => {
  const make = (id) =>
    workspace(
      block('head', 0, id ? { inputs: { X: { block: block(id) } } } : {}),
    );
  const versions = [make(), make('user'), make('agent')],
    d = diagnostic(...versions);
  assert.deepEqual(d.conflictValues.base, { present: false });
  assert.deepEqual(resolve(versions, choose(d, 'target')), make('agent'));
});

test('a disconnected or reused identity is never silently discarded by a connection choice', () => {
  const base = workspace(block('p'), block('a'));
  const live = workspace(block('p', 0, { next: { block: block('a') } }));
  const target = workspace(
    block('p', 0, { next: { block: block('agent') } }),
    block('a'),
  );
  const versions = [base, live, target];
  const d = diagnostic(...versions);
  assert.equal(d.choiceAvailable, undefined);
  assert.ok(d.conflictValues);
  assert.throws(() => resolve(versions, choose(d, 'target')), {
    code: 'ABS_MERGE_RESOLUTION_STALE',
  });
});

test('selecting an insertion cannot bypass another conflict on the shared tail', () => {
  const make = (id, value) => {
    const tail = block('tail', value);
    return workspace(
      block('head', 0, {
        next: { block: id ? block(id, 2, { next: { block: tail } }) : tail },
      }),
    );
  };
  const versions = [make(null, 1), make('user', 2), make('agent', 3)];
  const edge = choose(diagnostic(...versions), 'target');
  const field = diagnostic(...versions, [edge]);
  assert.equal(field.field, '/nodes/tail/value/fields/VALUE');
  assert.deepEqual(
    resolve(versions, edge, choose(field, 'current')),
    make('agent', 2),
  );
});

test('whole-node delete/edit and protected branch replacement cannot be forced', () => {
  const make = (id, deletable) =>
    workspace(block('p', 0, { next: { block: block(id, 0, { deletable }) } }));
  for (const versions of [
    [workspace(block('a')), workspace(), workspace(block('a', 2))],
    [make('old', false), make('user', true), make('agent', true)],
    [make('old', true), make('user', false), make('agent', true)],
  ]) {
    const d = diagnostic(...versions);
    assert.ok(d.conflictValues);
    assert.equal(d.choiceAvailable, undefined);
    assert.throws(() => resolve(versions, choose(d, 'target')), {
      code: 'ABS_MERGE_RESOLUTION_STALE',
    });
  }
});

test('wire format keeps bounded values and exact snapshot keys across repeated serialization', () => {
  const versions = [{ id: 'n' }, 'x'.repeat(4000), false].map((value) =>
    workspace(block('a', value)),
  );
  const d = diagnostic(...versions);
  const key = 'sha256:' + 'c'.repeat(64);
  const error = {
    code: 'ABS_DOCUMENT_MERGE_CONFLICT',
    message: 'conflict',
    diagnostic: { ...d, workingVersion: key, resolutionKey: key },
  };
  const wire = kernel.serializeAbsFailure(
    kernel.restoreAbsFailure(kernel.serializeAbsFailure(error)),
  );
  assert.deepEqual(wire, error);
  assert.deepEqual(d.conflictValues.base, present({ id: 'n' }));
  assert.equal(d.conflictValues.current.truncated, true);
  assert.ok(d.conflictValues.current.preview.length <= 384);
  assert.equal(
    root(resolve(versions, choose(d, 'current')), 'a').fields.VALUE.length,
    4000,
  );
  const invalid = kernel.serializeAbsFailure({
    ...error,
    diagnostic: { ...d, resolutionKey: 'bad', workingVersion: 'sha256:xxx' },
  });
  assert.equal(invalid.diagnostic.workingVersion, undefined);
  assert.equal(invalid.diagnostic.resolutionKey, undefined);
  assert.equal(
    kernel.serializeAbsFailure({ ...error, code: 'ABS_OTHER' }).diagnostic
      .conflictValues,
    undefined,
  );
});

test('diagnostics never disclose obvious secrets, whole documents or nested password literals', () => {
  const child = (secret) =>
    workspace(
      block('parent', 0, {
        inputs: {
          PASSWORD: { block: block('text', 1, { fields: { TEXT: secret } }) },
        },
      }),
    );
  for (const make of [
    child,
    (secret) => workspace(block('a', 1, { fields: { API_KEY: secret } })),
    (secret) => workspace(block('a', { token: secret })),
    (secret) => workspace(block('a', { pages: [secret] })),
    (secret) => workspace(block('a', 'Bearer ' + secret)),
  ]) {
    const versions = ['private1', 'private2', 'private3'].map(make);
    const d = diagnostic(...versions);
    assert.ok(d.conflictValues.target.truncated);
    assert.doesNotMatch(JSON.stringify(d), /private[123]/);
    assert.deepEqual(resolve(versions, choose(d, 'target')), versions[2]);
  }
});

test('a truncated pointer cannot authorize a choice and untrusted extra data cannot enter a diagnostic', () => {
  const versions = [1, 2, 3].map((n) => workspace(block('x'.repeat(300), n)));
  const d = diagnostic(...versions);
  assert.equal(d.choiceAvailable, undefined);
  const secret = { number: 3 };
  Object.defineProperty(secret, 'toJSON', {
    value() {
      throw Error('never run extension code');
    },
  });
  const cycle = {};
  cycle.self = cycle;
  const error = {
    code: 'ABS_DOCUMENT_MERGE_CONFLICT',
    diagnostic: {
      ...d,
      choiceAvailable: true,
      conflictValues: {
        base: { present: false, value: 'secret' },
        current: present(secret),
        target: present(cycle),
        surplus: 'discard',
      },
    },
  };
  const wire = kernel.serializeAbsFailure(error).diagnostic;
  assert.equal(wire.choiceAvailable, undefined);
  assert.equal(wire.truncated, true);
  assert.deepEqual(wire.conflictValues.current, present({ number: 3 }));
  assert.equal(wire.conflictValues.target.truncated, true);
  assert.doesNotMatch(JSON.stringify(wire), /secret|discard/);
});

test('resolving a field still verifies references against the merged model tables', () => {
  const make = (id) =>
    workspace(
      block('a', 0, { fields: { REF: { id, name: id, type: 'Number' } } }),
    );
  const versions = ['old', 'live', 'removed'].map(make);
  for (const version of versions)
    version.variables = ['old', 'live'].map((id) => ({
      id,
      name: id,
      type: 'Number',
    }));
  const d = diagnostic(...versions);
  const options = {
    referenceContracts: {
      $workspace: {
        fields: {
          a: {
            REF: {
              type: 'field_variable',
              symbol: {
                kind: 'variable',
                storage: 'variable-state',
                allowedTypes: ['Number'],
              },
            },
          },
        },
      },
    },
  };
  conflict(() =>
    kernel.mergeAbsStrictDocument(...versions, {
      ...options,
      resolutions: [choose(d, 'target')],
    }),
  );
  assert.deepEqual(
    kernel.mergeAbsStrictDocument(...versions, {
      ...options,
      resolutions: [choose(d, 'current')],
    }),
    versions[1],
  );
});

test('same-value edits are idempotent and unrelated current fields and opaque state survive', () => {
  const base = workspace(
    block('a', 1, {
      fields: { VALUE: 1, OTHER: 10 },
      extraState: { hidden: ['a'] },
    }),
  );
  const current = clone(base),
    target = clone(base);
  current.blocks.blocks[0].fields = { VALUE: 2, OTHER: 11 };
  target.blocks.blocks[0].fields.VALUE = 2;
  current.blocks.blocks[0].comment = { text: 'new comment', pinned: true };
  const merged = kernel.mergeAbsRequestWorkspace(base, current, target);
  assert.deepEqual(merged, current);
});

test('a current deletion and candidate edit conflict without resurrecting the deleted path', () => {
  const base = workspace(
    block('a', 1, { inputs: { VALUE: { block: block('child') } } }),
  );
  const current = workspace(),
    target = clone(base);
  target.blocks.blocks[0].inputs.VALUE.block.fields.VALUE = 2;
  conflict(() => kernel.mergeAbsRequestWorkspace(base, current, target));
  assert.deepEqual(current, workspace());
});

test('candidate deletion cannot discard a newer current node edit', () => {
  const base = workspace(block('a')),
    current = workspace(block('a', 2)),
    target = workspace();
  conflict(() => kernel.mergeAbsRequestWorkspace(base, current, target));
});

test('a field delta follows its stable ID through an unrelated disconnect instead of restoring the old edge', () => {
  const base = workspace(
    block('parent', 0, { inputs: { VALUE: { block: block('child') } } }),
  );
  const current = workspace(block('parent', 0), block('child'));
  const target = clone(base);
  target.blocks.blocks[0].inputs.VALUE.block.fields.VALUE = 2;
  const merged = kernel.mergeAbsRequestWorkspace(base, current, target);
  assert.equal(root(merged, 'parent').inputs?.VALUE?.block, undefined);
  assert.equal(root(merged, 'child').fields.VALUE, 2);
});

test('a reparent and a payload edit merge across different roots without duplicating the block', () => {
  const base = workspace(
    block('left', 0, { inputs: { VALUE: { block: block('child') } } }),
    block('right', 0),
  );
  const current = workspace(
    block('left', 0),
    block('right', 0, { inputs: { VALUE: { block: block('child') } } }),
  );
  const target = clone(base);
  target.blocks.blocks[0].inputs.VALUE.block.fields.VALUE = 9;
  const merged = kernel.mergeAbsRequestWorkspace(base, current, target);
  assert.equal(root(merged, 'left').inputs?.VALUE?.block, undefined);
  assert.equal(root(merged, 'right').inputs.VALUE.block.id, 'child');
  assert.equal(root(merged, 'right').inputs.VALUE.block.fields.VALUE, 9);
});

test('two different replacements of the same input slot conflict and do not turn the loser into a loose root', () => {
  const base = workspace(
    block('p', 0, { inputs: { VALUE: { block: block('old') } } }),
  );
  const current = workspace(
    block('p', 0, { inputs: { VALUE: { block: block('user') } } }),
  );
  const target = workspace(
    block('p', 0, { inputs: { VALUE: { block: block('agent') } } }),
  );
  conflict(() => kernel.mergeAbsRequestWorkspace(base, current, target));
});

test('independent live child and dormant shadow payload deltas preserve the exact slot metadata', () => {
  const base = workspace(
    block('p', 0, {
      inputs: {
        VALUE: {
          block: block('child'),
          shadow: block('shadow', 5, {
            shadow: true,
            extraState: { hidden: 7 },
          }),
          extension: { tag: 'keep' },
        },
      },
    }),
  );
  const current = clone(base),
    target = clone(base);
  current.blocks.blocks[0].inputs.VALUE.shadow.fields.VALUE = 6;
  target.blocks.blocks[0].inputs.VALUE.block.fields.VALUE = 2;
  const merged = kernel.mergeAbsRequestWorkspace(base, current, target);
  const slot = root(merged, 'p').inputs.VALUE;
  assert.equal(slot.block.fields.VALUE, 2);
  assert.equal(slot.shadow.fields.VALUE, 6);
  assert.deepEqual(slot.extension, { tag: 'keep' });
  assert.deepEqual(slot.shadow.extraState, { hidden: 7 });
});

test('overlapping opaque extraState objects are atomic conflicts, not speculative merged mutations', () => {
  const base = workspace(
    block('a', 1, { extraState: { first: 1, second: 1 } }),
  );
  const current = clone(base),
    target = clone(base);
  current.blocks.blocks[0].extraState.first = 2;
  target.blocks.blocks[0].extraState.second = 2;
  conflict(() => kernel.mergeAbsRequestWorkspace(base, current, target));
});

test('different current and candidate root order changes conflict', () => {
  const a = block('a'),
    b = block('b'),
    c = block('c');
  conflict(() =>
    kernel.mergeAbsRequestWorkspace(
      workspace(a, b, c),
      workspace(b, a, c),
      workspace(a, c, b),
    ),
  );
});

test('duplicate and multiply connected identities are rejected even on an equal-input fast path', () => {
  const duplicate = workspace(block('a'), block('a'));
  conflict(() =>
    kernel.mergeAbsRequestWorkspace(duplicate, duplicate, duplicate),
  );
  const child = block('child');
  const multiple = workspace(
    block('left', 0, { inputs: { VALUE: { block: child } } }),
    block('right', 0, { next: { block: clone(child) } }),
  );
  conflict(() => kernel.mergeAbsRequestWorkspace(multiple, multiple, multiple));
});

test('a full-document merge keeps unrelated pages, shared roots, layout, comments, models and unknown metadata', () => {
  const base = document(),
    current = clone(base),
    target = clone(base);
  base.sharedModel.procedureBlocks.push(
    block('procedure', 0, { extraState: { params: [], extension: 'keep' } }),
  );
  current.sharedModel = clone(base.sharedModel);
  target.sharedModel = clone(base.sharedModel);
  current.pages[1].content.blocks.blocks[0].fields.VALUE = 7;
  current.pages[0].content.blocks.blocks[0].x = 100;
  current.pages[0].viewState = { scale: 2, scrollX: 7, scrollY: 9 };
  target.pages[0].content.blocks.blocks[0].fields.VALUE = 3;
  const merged = kernel.mergeAbsHistoryDocument(base, current, target);
  assert.equal(merged.pages[0].content.blocks.blocks[0].fields.VALUE, 3);
  assert.equal(merged.pages[1].content.blocks.blocks[0].fields.VALUE, 7);
  assert.equal(merged.pages[0].content.blocks.blocks[0].x, 100);
  assert.deepEqual(merged.pages[0].viewState, current.pages[0].viewState);
  assert.deepEqual(merged.sharedModel, base.sharedModel);
  assert.deepEqual(merged.extension, base.extension);
});

test('deleting a page conflicts with a candidate edit on that page', () => {
  const base = document(),
    current = clone(base),
    target = clone(base);
  current.pages = current.pages.filter((page) => page.id !== 'two');
  current.openedPageIds = ['one'];
  target.pages[1].content.blocks.blocks[0].fields.VALUE = 8;
  historyConflict(() => kernel.mergeAbsHistoryDocument(base, current, target));
});

test('stable-ID field edits follow a current move to another page', () => {
  const base = document(),
    current = clone(base),
    target = clone(base);
  const moved = current.pages[0].content.blocks.blocks.pop();
  current.pages[1].content.blocks.blocks.push(moved);
  target.pages[0].content.blocks.blocks[0].fields.VALUE = 9;
  const merged = kernel.mergeAbsHistoryDocument(base, current, target);
  assert.equal(merged.pages[0].content.blocks.blocks.length, 0);
  assert.equal(
    merged.pages[1].content.blocks.blocks.find((item) => item.id === 'a').fields
      .VALUE,
    9,
  );
});

test('shared model deletion versus an edit conflicts and duplicate model IDs are rejected before fast paths', () => {
  const base = document();
  base.sharedModel.variables = [{ id: 'v', name: 'count', type: '' }];
  const current = clone(base),
    target = clone(base);
  current.sharedModel.variables[0].name = 'new count';
  target.sharedModel.variables = [];
  historyConflict(() => kernel.mergeAbsHistoryDocument(base, current, target));
  const duplicate = clone(base);
  duplicate.sharedModel.variables.push(
    clone(duplicate.sharedModel.variables[0]),
  );
  historyConflict(() =>
    kernel.mergeAbsHistoryDocument(duplicate, duplicate, duplicate),
  );
});

test('opaque metadata with ID-like entries is not treated as a model table', () => {
  const base = document();
  base.extension = { records: [{ id: 'same', a: 1, b: 1 }] };
  const current = clone(base),
    target = clone(base);
  current.extension.records[0].a = 2;
  target.extension.records[0].b = 2;
  historyConflict(() => kernel.mergeAbsHistoryDocument(base, current, target));
});

test('global page/shared block identity and page-selection integrity are checked on identical documents', () => {
  const duplicate = document();
  duplicate.sharedModel.procedureBlocks.push(block('a'));
  historyConflict(() =>
    kernel.mergeAbsHistoryDocument(duplicate, duplicate, duplicate),
  );
  const absent = document();
  absent.activePageId = 'missing';
  historyConflict(() => kernel.mergeAbsHistoryDocument(absent, absent, absent));
});

test('prototype-like IDs remain ordinary identities and merge never mutates its three input versions', () => {
  const base = workspace(block('__proto__'), block('constructor')),
    current = clone(base),
    target = clone(base);
  current.blocks.blocks[1].comment = 'new';
  target.blocks.blocks[0].fields.VALUE = 4;
  const before = [base, current, target].map((value) => JSON.stringify(value));
  const merged = kernel.mergeAbsRequestWorkspace(base, current, target);
  assert.equal(root(merged, '__proto__').fields.VALUE, 4);
  assert.equal(root(merged, 'constructor').comment, 'new');
  assert.deepEqual(
    [base, current, target].map((value) => JSON.stringify(value)),
    before,
  );
});

test('large independent roots preserve every identity and full payload while applying a small delta', () => {
  const base = workspace(
    ...Array.from({ length: 3000 }, (_, i) => block(`node-${i}`, i)),
  );
  const current = clone(base),
    target = clone(base);
  current.blocks.blocks[2999].comment = 'latest';
  target.blocks.blocks[0].fields.VALUE = -1;
  const merged = kernel.mergeAbsRequestWorkspace(base, current, target);
  assert.equal(merged.blocks.blocks.length, 3000);
  assert.equal(root(merged, 'node-0').fields.VALUE, -1);
  assert.equal(root(merged, 'node-2999').comment, 'latest');
  assert.deepEqual(
    merged.blocks.blocks.map((item) => item.id),
    base.blocks.blocks.map((item) => item.id),
  );
});

test('disjoint additions to previously absent known field and input dictionaries merge', () => {
  const base = workspace({ id: 'p', type: 'merge_test' }),
    current = clone(base),
    target = clone(base);
  current.blocks.blocks[0].fields = { CURRENT: 1 };
  target.blocks.blocks[0].fields = { TARGET: 2 };
  current.blocks.blocks[0].inputs = { FIRST: { block: block('first') } };
  target.blocks.blocks[0].inputs = { SECOND: { block: block('second') } };
  const result = kernel.mergeAbsRequestWorkspace(base, current, target).blocks
    .blocks[0];
  assert.deepEqual(result.fields, { CURRENT: 1, TARGET: 2 });
  assert.equal(result.inputs.FIRST.block.id, 'first');
  assert.equal(result.inputs.SECOND.block.id, 'second');
});

test('individually valid opposing connection deltas cannot merge into a cycle', () => {
  const base = workspace(block('a'), block('b'));
  const current = workspace(block('a', 1, { next: { block: block('b') } }));
  const target = workspace(block('b', 1, { next: { block: block('a') } }));
  conflict(() => kernel.mergeAbsRequestWorkspace(base, current, target));
});

test('a dormant shadow cannot be promoted into a loose root', () => {
  const invalid = workspace(block('shadow', 1, { shadow: true }));
  conflict(() => kernel.mergeAbsRequestWorkspace(invalid, invalid, invalid));
});

test('declared model references on another page prevent deleting their shared model', () => {
  const base = document();
  base.sharedModel.variables = [{ id: 'v', name: 'count', type: 'Number' }];
  const current = clone(base),
    target = clone(base);
  current.pages[1].content.blocks.blocks[0].fields.REF = {
    id: 'v',
    name: 'count',
    type: 'Number',
  };
  target.sharedModel.variables = [];
  const contract = {
    fields: {
      b: {
        REF: {
          type: 'field_variable',
          symbol: {
            kind: 'variable',
            storage: 'variable-state',
            allowedTypes: ['Number'],
          },
        },
      },
    },
  };
  conflict(() =>
    kernel.mergeAbsStrictDocument(base, current, target, {
      referenceContracts: { two: contract },
    }),
  );
  const unchangedModel = kernel.mergeAbsStrictDocument(base, current, base, {
    referenceContracts: { two: contract },
  });
  assert.deepEqual(unchangedModel, current);
});

test('a newly retained procedure call and concurrent definition deletion fail complete contract verification', () => {
  const base = document();
  base.sharedModel.procedureBlocks = [
    block('definition', 0, {
      fields: { NAME: 'run' },
      extraState: { args: [] },
    }),
  ];
  const current = clone(base),
    target = clone(base);
  current.pages[1].content.blocks.blocks.push(
    block('call', 0, { extraState: { name: 'run', args: [] } }),
  );
  target.sharedModel.procedureBlocks = [];
  const contract = {
    fields: {},
    procedures: {
      definition: {
        role: 'definition',
        namePath: '/fields/NAME',
        parametersPath: '/extraState/args',
        parameterNamePath: '',
        returns: false,
      },
      call: {
        role: 'call',
        namePath: '/extraState/name',
        parametersPath: '/extraState/args',
        parameterNamePath: '',
        returns: false,
      },
    },
  };
  conflict(() =>
    kernel.mergeAbsStrictDocument(base, current, target, {
      referenceContracts: { two: contract },
    }),
  );
  assert.equal(
    kernel.mergeAbsStrictDocument(base, current, base, {
      referenceContracts: { two: contract },
    }).sharedModel.procedureBlocks[0].id,
    'definition',
  );
});

test('absent versus native-empty model tables do not reject an unrelated new declared model', () => {
  const base = workspace(block('a')),
    current = clone(base),
    target = clone(base);
  current.variables = [];
  target.variables = [{ id: 'v', name: 'count', type: '' }];
  assert.deepEqual(
    kernel.mergeAbsRequestWorkspace(base, current, target).variables,
    target.variables,
  );
});

test('independent root insertions keep their anchors and newly colliding IDs are not blended', () => {
  const base = workspace(block('a'), block('c'));
  const current = workspace(block('a'), block('b'), block('c'));
  const target = workspace(block('a'), block('d'), block('c'));
  assert.deepEqual(
    kernel
      .mergeAbsRequestWorkspace(base, current, target)
      .blocks.blocks.map((value) => value.id),
    ['a', 'b', 'd', 'c'],
  );
  conflict(() =>
    kernel.mergeAbsRequestWorkspace(
      workspace(),
      workspace(block('collision', 1)),
      workspace(block('collision', 2)),
    ),
  );
});

test('next edges and their unknown slot attributes retain unrelated current changes', () => {
  const base = workspace(
    block('a', 1, {
      next: { block: block('b', 2), extension: { keep: true } },
    }),
  );
  const current = workspace(
    block('a'),
    block('other', 0, { next: { block: block('b', 2) } }),
  );
  const target = clone(base);
  target.blocks.blocks[0].next.block.fields.VALUE = 3;
  const result = kernel.mergeAbsRequestWorkspace(base, current, target);
  assert.equal(root(result, 'a').next, undefined);
  assert.equal(root(result, 'other').next.block.fields.VALUE, 3);
  assert.deepEqual(base.blocks.blocks[0].next.extension, { keep: true });
});

test('a long sequential stack uses stable-ID traversal without recursive merge of its serialized next chain', () => {
  const make = () => {
    let head = block('chain-2047');
    for (let at = 2046; at >= 0; at--)
      head = block(`chain-${at}`, at, { next: { block: head } });
    return workspace(head);
  };
  const base = make(),
    current = make(),
    target = make();
  current.blocks.blocks[0].comment = 'live';
  let tail = target.blocks.blocks[0];
  while (tail.next) tail = tail.next.block;
  tail.fields.VALUE = -1;
  const result = kernel.mergeAbsRequestWorkspace(base, current, target);
  let count = 0,
    cursor = result.blocks.blocks[0];
  while (cursor) {
    count++;
    if (!cursor.next) assert.equal(cursor.fields.VALUE, -1);
    cursor = cursor.next?.block;
  }
  assert.equal(count, 2048);
  assert.equal(result.blocks.blocks[0].comment, 'live');
});

test('own prototype-like field keys are data and absent keys never read an inherited object', () => {
  const base = workspace(block('a')),
    current = clone(base),
    target = clone(base);
  current.blocks.blocks[0].fields.CURRENT = 2;
  target.blocks.blocks[0].fields = JSON.parse(
    '{"VALUE":1,"__proto__":"persist","constructor":"data"}',
  );
  const fields = kernel.mergeAbsRequestWorkspace(base, current, target).blocks
    .blocks[0].fields;
  assert.equal(Object.hasOwn(fields, '__proto__'), true);
  assert.equal(fields.__proto__, 'persist');
  assert.equal(fields.constructor, 'data');
  assert.equal(fields.CURRENT, 2);
  assert.equal(Object.getPrototypeOf(fields), Object.prototype);
});

function fieldEditFixture(input = false, tail = true) {
  const fixture = removalFixture({ input, tail });
  const { branch, versions: [base, , target] } = fixture;
  const old = branch(base), edited = branch(target);
  edited.id = old.id;
  edited.inputs = clone(old.inputs);
  edited.inputs.TEXT.block.fields.VALUE = 88;
  return fixture;
}

for (const input of [false, true]) {
  for (const tail of [false, true]) {
    test((input ? 'input' : 'next') + (tail ? ' before tail' : ' at end') +
      ' permits a reviewed field-only edit of one removed statement, keeping live neighbors', async () => {
      const { inspect, run, versions, branch, head } = fieldEditFixture(input, tail);
      const original = clone(versions);
      conflict(() => kernel.mergeAbsStrictDocument(...versions));
      const info = await inspect();
      assert.equal(info.choiceAvailable, true);
      assert.equal(info.field, '/nodes/parent/value/' + (input ? 'inputs/DO~1~0' : 'next') + '/block');
      assert.deepEqual(info.conflictValues, {
        base: present({ block: 'old' }),
        current: { present: false },
        target: present({ block: 'old', editedFields: true }),
      });
      for (const side of ['current', 'target']) {
        const merged = await run([decision(info, side)]);
        assert.equal(head(merged).fields.VALUE, 12);
        assert.equal(head(merged).comment, 'other edit');
        const kept = branch(merged);
        if (side === 'target') {
          assert.equal(kept.id, 'old');
          assert.equal(kept.inputs.TEXT.block.id, 'old-text');
          assert.equal(kept.inputs.TEXT.block.fields.VALUE, 88);
        }
        assert.deepEqual(side === 'target' ? kept.next?.block : kept,
          tail ? block('tail', 45, { comment: 'retain' }) : undefined);
      }
      await assert.rejects(run([decision(info)], { version: 'sha256:' + '7'.repeat(64) }), { code: 'ABS_MERGE_RESOLUTION_STALE' });
      assert.deepEqual(versions, original);
    });
  }
}

test('review excludes moved children, protected or structurally modified statements, opaque state and mismatched tails', async () => {
  for (const change of [
    (old, next) => { old.deletable = next.deletable = false; },
    (old, next) => { old.inputs.TEXT.block.editable = next.inputs.TEXT.block.editable = false; },
    (old, next) => { old.inputs.TEXT.block.movable = next.inputs.TEXT.block.movable = false; },
    (_, next) => { next.comment = 'additional state'; },
    (_, next) => { next.extraState = { other: true }; },
    (_, next) => { next.type = 'other'; },
    (_, next) => { next.disabledReasons = ['MANUALLY_DISABLED']; },
    (_, next) => { next.inputs.TEXT.block.fields.VALUE = { id: 'unknown' }; },
    (_, next) => { next.inputs.TEXT.block.fields.NEW = 99; },
    (_, next) => { next.next = { block: block('insert', 0, { next: next.next }) }; },
    (_, next) => { next.inputs.MOVED = next.inputs.TEXT; delete next.inputs.TEXT; },
    (old, next, head) => { head.next.block = block('manual', 3, { next: head.next }); },
  ]) {
    const { inspect, branch, head, versions: [base, current, target] } = fieldEditFixture();
    change(branch(base), branch(target), head(current));
    const info = await inspect();
    assert.notEqual(info.choiceAvailable, true, String(change));
  }
});

test('an unchanged removed branch stays removed and only the deliberate scalar delta may return', async () => {
  const { run, inspect, branch, versions: [, , target] } = fieldEditFixture();
  branch(target).inputs.TEXT.block.fields.VALUE = 1;
  assert.equal(branch(await run()).id, 'tail');
  branch(target).fields.VALUE = 55;
  const info = await inspect();
  assert.equal(branch(await run([decision(info)])).fields.VALUE, 55);
});

// A session can already have copied the user's insertion into the draft.
// Its transient IDs are independent of the IDs on the current canvas.
function matchingInsertFixture(input, tail, copies = 1) {
  const make = (side) => {
    let next = tail ? block('tail', side === 'live' ? 8 : 1, side === 'draft' ? { comment: 'edited' } : {}) : undefined;
    for (let i = copies; side && i > 0; i--) {
      const id = side + i;
      const inputs = {
        TEXT: { block: block(id + '-text', 3), shadow: block(id + '-shadow', 1) },
        'V/A~': { block: block(id + '-other', 1), check: 'String' },
      };
      next = block(id, 2, {
        disabledReasons: ['MANUALLY_DISABLED'],
        inputs: side === 'draft' ? Object.fromEntries(Object.entries(inputs).reverse()) : inputs,
        ...(next && { next: { block: next } }),
      });
    }
    const slot = next ? { block: next } : {};
    const item = block('head', 10, input ? { inputs: { STACK: slot } } : { next: slot });
    return document(workspace(item));
  };
  const first = (doc) => {
    const item = root(doc.pages[0].content, 'head');
    return (input ? item.inputs.STACK : item.next).block;
  };
  const versions = [make(), make('live'), make('draft')];
  const merge = () => kernel.mergeAbsStrictDocument(...versions, { collectConflicts: true, reuseMatchingInsertions: true });
  return { first, versions, merge };
}

for (const input of [true, false]) {
  for (const tail of [true, false]) {
    test('tracked matching inserts retain every current ID and shadow (' +
      (input ? 'input' : 'next') + ', ' + (tail ? 'shared tail' : 'empty slot') + ')', () => {
      const { first, versions, merge } = matchingInsertFixture(input, tail, 2);
      const saved = clone(versions);
      const expected = clone(versions[1]);
      if (tail) first(expected).next.block.next.block.comment = 'edited';
      assert.deepEqual(merge(), expected);
      assert.deepEqual(versions, saved);
      // History and ordinary merge callers still require explicit choices.
      conflict(() => kernel.mergeAbsStrictDocument(...versions));
    });
  }
}

test('tracked inserts with a different count, slot, metadata, state or field still require review', () => {
  for (const change of [
    b => { b.disabledReasons = []; },
    b => { b.inputs.TEXT.block.fields.VALUE = 4; },
    b => { b.inputs.TEXT.shadow.fields.VALUE = 6; },
    b => { b.inputs['V/A~'].check = 'Number'; },
    b => { b.comment = 'new'; },
    b => { b.extraState = { producer: 1 }; },
    b => { b.next = b.next.block.next; },
    b => { b.inputs.MOVED = b.inputs.TEXT; delete b.inputs.TEXT; },
    b => { b.inputs.TEXT.block.type = 'other'; },
  ]) {
    const { first, versions, merge } = matchingInsertFixture(false, true, 2);
    change(first(versions[2]));
    const saved = clone(versions);
    conflict(merge);
    assert.deepEqual(versions, saved);
  }
});

test('an independently replaced original subtree is not treated as an insertion', () => {
  const { first, versions, merge } = matchingInsertFixture(true, true);
  first(versions[1]).next.block = block('different-live', 5);
  first(versions[2]).next.block = block('different-draft', 5);
  conflict(merge);
});
