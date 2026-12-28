import { navigateBlocklyCanvas } from './blockly-canvas-navigation';

describe('Blockly canvas navigation', () => {
  const fixture = () => {
    const items = ['first', 'second'].map(id => ({
      id, type: 'time_delay', isInsertionMarker: () => false, getSurroundParent: () => null,
      getRelativeToSurfaceXY: () => ({ x: 10, y: 20 }),
      getRootBlock: () => ({ id: 'setup', getSvgRoot: () => null }),
    }));
    let scopeId = '';
    const ws = {
      getMetrics: () => ({ viewWidth: 600, viewHeight: 400, viewLeft: -ws.scrollX, viewTop: -ws.scrollY }),
      getBlockById: (id: string) => items.find(item => item.id === id),
      isDragging: () => false,
      centerOnBlock: jasmine.createSpy('center'), zoomToFit: jasmine.createSpy('fit'),
      scrollX: 10, scrollY: 20, scale: 1,
      scroll: (x: number, y: number) => { ws.scrollX = x; ws.scrollY = y; },
      zoomCenter: (n: number) => { ws.scale *= 2 ** n; },
      options: { zoomOptions: { minScale: .5, maxScale: 2, scaleSpeed: 2 } },
    };
    const selected = jasmine.createSpy('select');
    const run = (input: any): any => navigateBlocklyCanvas({
      workspace: ws as any, selectBlock: selected, selectView: id => { scopeId = id; },
      view: () => ({ scopeId, visibleCount: 3, totalCount: 3, options: [{ id: 'setup', label: 'setup()', count: 3 }] }),
      search: query => query === 'delay' ? items.map(item => ({ blockId: item.id, displayText: item.type })) : [],
    }, input);
    return { run, selected, ws, items };
  };

  it('returns candidates without moving until a unique block is requested', () => {
    const { run, selected, ws, items } = fixture();
    expect(run({ action: 'inspect' }).views[0].scopeId).toBe('setup');
    expect(run({ action: 'find', query: 'delay' }).total).toBe(2);
    const conflict = run({ action: 'focus', query: 'delay' });
    expect(conflict.code).toBe('BLOCKLY_VIEW_AMBIGUOUS');
    expect(conflict.matches.map(item => item.blockId)).toEqual(['first', 'second']);
    expect(run({ action: 'focus', blockId: 'missing' }).ok).toBeFalse();
    expect(ws.centerOnBlock).not.toHaveBeenCalled();
    expect(selected).not.toHaveBeenCalled();
    expect(run({ action: 'focus', blockId: 'second' }).target.x).toBe(10);
    expect(ws.centerOnBlock).toHaveBeenCalledOnceWith('second', true);
    expect(selected).toHaveBeenCalledOnceWith(items[1]);
  });

  it('uses native scroll, zoom limits and reversible function views', () => {
    const { run, ws } = fixture();
    expect(run({ action: 'view', scopeId: 'setup' }).viewport.scopeId).toBe('setup');
    expect(run({ action: 'view', scopeId: '' }).viewport.scopeId).toBe('');
    expect(run({ action: 'pan', dx: 30, dy: -70 }).viewport).toEqual(jasmine.objectContaining({viewLeft: 20, viewTop: -90}));
    expect(run({ action: 'zoom', scale: 5 }).viewport.scale).toBe(2);
    expect(run({ action: 'zoom', scale: .5 }).viewport.scale).toBe(.5);
    expect(run({ action: 'fit' }).ok).toBeTrue();
    expect(ws.zoomToFit).toHaveBeenCalledTimes(1);
  });

  it('refuses incompatible fields, invalid coordinates, a collapsed parent and active drags', () => {
    const { run, selected, ws, items } = fixture();
    for (const value of [
      {action: 'focus', query: 'delay', blockId: 'first'}, {action: 'fit', save: true},
      {action: 'view', scopeId: 'missing'}, {action: 'zoom', scale: Infinity},
      {action: 'pan', dx: NaN}, {action: 'pan', dy: 10001}, {action: 'find', query: '  '}, {action: 'constructor'},
    ]) expect(run(value).ok).toBeFalse();
    (items[0] as any).getSurroundParent = () => ({ isCollapsed: () => true });
    expect(run({action: 'focus', blockId: 'first'}).code).toBe('BLOCKLY_BLOCK_COLLAPSED');
    ws.isDragging = () => true;
    expect(run({action: 'fit'}).code).toBe('BLOCKLY_VIEW_BUSY');
    expect(selected).not.toHaveBeenCalled();
    expect(ws.zoomToFit).not.toHaveBeenCalled();
  });
});
