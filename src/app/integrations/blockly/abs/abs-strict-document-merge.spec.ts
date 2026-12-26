import type { AbsChangeCapture } from './abs-change-evidence';
import type { AbsMergeConflict } from './abs-conflict-values';
import type { AbsGenerationCandidateRequest } from './abs-generation-protocol';
import { mergeWithReview, type AbsMergeReview } from './abs-merge-review';
import { AbsSyncError } from './abs-state';
import { mergeAbsStrictDocument } from './abs-strict-document-merge';

describe('strict native comment merge', () => {
  const path = '/nodes/a~1~0b/value/icons/comment/text';
  const reason = 'different-value-or-delete-edit';
  const workspace = (text?: string, bubble = {}, other = {}): any => {
    const icons = { ...other, ...(text === undefined ? {} : { comment: { text, ...bubble } }) };
    return { blocks: { blocks: [{ id: 'a/~b', type: 'example', ...(Object.keys(icons).length && { icons }) }] } };
  };
  const root = (value: any) => value.blocks.blocks[0];
  function failure(operation: () => unknown, code = 'ABS_DOCUMENT_MERGE_CONFLICT') {
    try { operation(); } catch (error) {
      if (!(error instanceof AbsSyncError)) throw error;
      expect(error.code).toBe(code);
      return error.diagnostic!;
    }
    throw Error('Expected the merge to stop.');
  }

  it('merges an independent bubble move, resize and sibling icon edit without review', () => {
    const base = workspace('old', { x: 10, y: 20, width: 160, height: 80, pinned: false });
    const current = workspace('old', { x: 21, y: 31, width: 180, height: 99, pinned: true }, { other: { a: 1 } });
    const target = structuredClone(base);
    root(target).icons.comment.text = 'new';
    const merged = mergeAbsStrictDocument(base, current, target);
    expect(root(merged).icons).toEqual({ other: { a: 1 }, comment: { ...root(current).icons.comment, text: 'new' } });
    root(merged).icons.other.a = 2;
    expect(root(current).icons.other.a).toBe(1);
    expect(root(current).icons.comment.text).toBe('old');
  });

  it('reviews only text alongside ordinary fields and retains the manual bubble for either choice', () => {
    const states = ['old', 'manual', 'proposed'].map((text, i) => {
      const value = workspace(text, { width: i === 1 ? 205 : 160, pinned: i === 1 }, { other: { data: 'internal' } });
      root(value).fields = { NUMBER: i };
      return value;
    });
    const [base, current, target] = states;
    const detail = failure(() => mergeAbsStrictDocument(base, current, target, { collectConflicts: true }));
    const conflicts = detail.conflicts as AbsMergeConflict[];
    expect(conflicts.length).toBe(2);
    expect(conflicts.find(item => item.field === path)?.conflictValues).toEqual({
      base: { present: true, value: 'old' }, current: { present: true, value: 'manual' },
      target: { present: true, value: 'proposed' },
    });
    expect(JSON.stringify(detail)).not.toMatch(/internal|pinned|width/);
    for (const choice of ['current', 'target'] as const) {
      const resolutions = conflicts.map(({ field, reason }) => ({ field, reason, choice: field === path ? choice : 'current' as const }));
      const merged = mergeAbsStrictDocument(base, current, target, { collectConflicts: true, resolutions });
      expect(root(merged).icons.comment).toEqual({ text: choice === 'current' ? 'manual' : 'proposed', width: 205, pinned: true });
      expect(root(merged).fields.NUMBER).toBe(1);
    }
  });

  it('handles competing additions and explicit removal without manufacturing empty icons', () => {
    const current = workspace('manual'), target = workspace('pending');
    const add = failure(() => mergeAbsStrictDocument(workspace(), current, target));
    expect(add.field).toBe(path);
    expect(add.conflictValues!.base).toEqual({ present: false });
    for (const other of [{}, { label: { value: 'keep' } }]) {
      const base = workspace('old', {}, other), changed = workspace('manual', { x: 45, y: 10 }, other);
      const deleted = workspace(undefined, {}, other);
      const detail = failure(() => mergeAbsStrictDocument(base, changed, deleted));
      expect(detail.conflictValues!.target).toEqual({ present: false });
      const resolutions = [{ field: path, reason, choice: 'target' as const }];
      expect(mergeAbsStrictDocument(base, changed, deleted, { resolutions })).toEqual(deleted);
      expect(mergeAbsStrictDocument(base, deleted, changed, { resolutions })).toEqual(changed);
    }
  });

  it('withholds conflicting metadata, malformed comments and opaque extensions even with a forged path', () => {
    const triples = [
      [workspace('old'), workspace('manual', { width: 133 }), workspace('new', { width: 188 })],
      [workspace('old'), workspace('old', { pinned: true }), workspace()],
      [workspace('old'), workspace('manual', { custom: 'private' }), workspace('new')],
      [workspace('old'), workspace('manual', { text: { value: 'private' } }), workspace('new')],
      [workspace('old'), workspace('left', {}, { extra: 'private' }), workspace('right', {}, { extra: 'other' })],
    ];
    for (const [base, current, target] of triples) {
      const detail = failure(() => mergeAbsStrictDocument(base, current, target, { collectConflicts: true }));
      expect(detail.choiceAvailable).toBeFalsy();
      expect(detail.conflictValues).toBeUndefined();
      expect(JSON.stringify(detail)).not.toContain('private');
      const resolutions = [{ field: path, reason, choice: 'target' as const }];
      failure(() => mergeAbsStrictDocument(base, current, target, { resolutions }), 'ABS_MERGE_RESOLUTION_STALE');
    }
  });

  it('uses the same redaction, host keys and working-version checks as field decisions', async () => {
    const base = workspace('old'), current = workspace('password=hidden-value'), target = workspace('proposed');
    const version = 'sha256:' + 'a'.repeat(64);
    const candidateId = crypto.randomUUID();
    const run = (review?: AbsMergeReview, live = version) => mergeWithReview(
      { evidence: { base: { document: JSON.stringify(base) }, review } } as AbsChangeCapture,
      { workingCandidate: { version: 1, id: candidateId, revisionHash: 'e'.repeat(64) } } as AbsGenerationCandidateRequest,
      () => ({ pageId: 'main', text: 'program', retained: [], removed: [], retired: [] }),
      async () => live,
      choices => mergeAbsStrictDocument(base, current, target, {
        collectConflicts: true, resolutions: choices?.map(({ field, reason, choice }) => ({ field, reason, choice })),
      }));
    const error: AbsSyncError = await run().then(() => fail('Unreviewed comment'), error => error);
    expect(error.code).toBe('ABS_DOCUMENT_MERGE_CONFLICT');
    expect(JSON.stringify(error.diagnostic)).not.toContain('hidden-value');
    const { field, workingVersion, resolutionKey } = error.diagnostic!;
    expect(field).toBe(path);
    const review: AbsMergeReview = { workingVersion: workingVersion!,
      choices: [{ field: path, reason, choice: 'target', resolutionKey: resolutionKey! }] };
    expect(await run(review)).toEqual(target);
    await expectAsync(run(review, 'sha256:' + 'b'.repeat(64)))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_MERGE_RESOLUTION_STALE' }));
    review.choices[0].field = path.replace('text', 'width');
    await expectAsync(run(review)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_MERGE_RESOLUTION_STALE' }));
  });
});
