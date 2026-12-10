import { ComponentFixture, TestBed } from '@angular/core/testing';
import { TranslateModule } from '@ngx-translate/core';
import { Subject } from 'rxjs';
import { NzMessageService } from 'ng-zorro-antd/message';
import { UiService } from '@core/app-shell/public-api';
import { ElectronService, LogService, LogOptions, LogReadOptions } from '@core/platform/public-api';
import { ToolI18nService } from '@core/preferences/public-api';
import { ProjectService } from '@domain/project/public-api';
import { LogComponent } from './log.component';

describe('通知定位虚拟日志', () => {
  let fixture: ComponentFixture<LogComponent>;
  let entries: LogOptions[];
  let hostEntries: LogOptions[];
  let projectStreamId: string;
  let updates: Subject<LogOptions>;
  let reads: jasmine.Spy;
  let clears: jasmine.Spy;

  async function waitFor(check: () => boolean): Promise<void> {
    const deadline = Date.now() + 4000;
    while (!check() && Date.now() < deadline) {
      fixture.detectChanges();
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(check()).toBeTrue();
  }

  beforeEach(async () => {
    projectStreamId = 'coder-a';
    entries = Array.from({ length: 1200 }, (_, i) => ({
      title: '编译', detail: `output-${i}\n${'variable-height line\n'.repeat(i % 6)}`,
      timestamp: 1000 + i, state: i === 80 ? 'warn' : 'info', mergeKey: `entry-${i}`, streamId: projectStreamId,
    }));
    hostEntries = Array.from({ length: 700 }, (_, i) => ({
      title: '宿主', detail: i === 80 ? 'Original host error EACCES' : `host-${i}`,
      timestamp: 1000 + i, mergeKey: `entry-${i}`, streamId: 'main',
    }));
    updates = new Subject<LogOptions>();
    reads = jasmine.createSpy('readPage').and.callFake(async (options: LogReadOptions, streamId = projectStreamId) => {
      const selected = streamId === 'main' ? hostEntries : entries;
      const limit = options.limit || 500;
      const end = options.mode === 'before' ? options.beforeOffset! : selected.length;
      const start = options.mode === 'after' ? options.afterOffset! : 0;
      const matches = selected.slice(start, end).filter(item =>
        (!options.errorsOnly || item.state === 'error') && (!options.keyword || item.detail!.includes(options.keyword)));
      const page = options.mode === 'after' ? matches.slice(0, limit) : matches.slice(-limit);
      return { generation: 0, entries: page, beforeOffset: Math.max(0, end - page.length), nextOffset: selected.length,
        hasMore: options.mode !== 'after' && end > page.length };
    });
    clears = jasmine.createSpy('clear').and.callFake(async (streamId: string) => {
      if (streamId === 'main') hostEntries = [];
      else entries = [];
    });
    await TestBed.configureTestingModule({
      imports: [LogComponent, TranslateModule.forRoot()],
      providers: [
        { provide: LogService, useValue: {
          stateSubject: updates, readPage: reads, clear: clears, ownStreamId: 'main',
          get displayStreamId() { return projectStreamId; },
        } },
        { provide: NzMessageService, useValue: { error: jasmine.createSpy('error') } },
        { provide: UiService, useValue: {} },
        { provide: ProjectService, useValue: {} },
        { provide: ElectronService, useValue: {} },
        { provide: ToolI18nService, useValue: { load: async () => {} } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(LogComponent);
    Object.assign(fixture.nativeElement.style, { position: 'absolute', top: '0', width: '600px', height: '240px' });
    document.body.appendChild(fixture.nativeElement);
    fixture.detectChanges();
  });

  afterEach(() => fixture.destroy());

  function focusedRowIsAtTop(): boolean {
    const box = fixture.nativeElement.querySelector('.log-box')?.getBoundingClientRect();
    const row = fixture.nativeElement.querySelector('.item.focused')?.getBoundingClientRect();
    return !!box && !!row && Math.abs(row.top - box.top) < 3;
  }

  it('首次加载时定位较早的变高日志，清除筛选，并保持后续输出不抢走位置', async () => {
    const component = fixture.componentInstance;
    component.onLogSearchChange('unrelated');
    component.onErrorFilterChange(true);
    await component.reveal(entries[80]);
    expect(component.logSearchKeyword).toBe('');
    expect(component.showOnlyErrors).toBeFalse();
    expect(reads.calls.allArgs().some(([options]) => options.mode === 'before')).toBeTrue();
    await waitFor(focusedRowIsAtTop);
    expect(fixture.nativeElement.querySelector('.item.focused').textContent).toContain('output-80');
    entries.push({ detail: 'later output', timestamp: 3000 });
    updates.next(entries.at(-1)!);
    await waitFor(() => component.logList().at(-1)?.detail === 'later output');
    expect(focusedRowIsAtTop()).toBeTrue();
    // 点击相同通知时，即使用户已经移到别处，也重新定位。
    component.virtualizer.scrollToIndex(1000, { align: 'start' });
    await component.reveal(entries[80]);
    await waitFor(focusedRowIsAtTop);
  });

  it('重复定位同一批日志时保留变高行的测量值，避免上一条正文挡住异常标题', async () => {
    entries = [
      { title: '获取 SDK 路径失败', detail: '错误详情\n详细路径\n请检查安装目录', timestamp: 1000,
        state: 'error', mergeKey: 'sdk-error', streamId: projectStreamId },
      { title: '部分积木库安装失败', detail: 'No matching version found', timestamp: 1001,
        state: 'error', mergeKey: 'library-error', streamId: projectStreamId },
    ];
    const component = fixture.componentInstance;
    const rowsDoNotOverlap = () => {
      const [first, second] = fixture.nativeElement.querySelectorAll('.log-box .item');
      return !!second && first.getBoundingClientRect().bottom <= second.getBoundingClientRect().top + 1;
    };

    await component.reveal(entries[1]);
    await waitFor(rowsDoNotOverlap);
    await component.reveal(entries[1]);
    await waitFor(rowsDoNotOverlap);
    expect(fixture.nativeElement.querySelector('.item.focused').textContent).toContain('部分积木库安装失败');
  });

  it('切换到同样条数的宿主日志后使用新日志的行键', async () => {
    entries = [{ title: '工程日志', detail: 'project output', mergeKey: 'project', streamId: projectStreamId }];
    hostEntries = [{ title: '宿主日志', detail: 'host output', mergeKey: 'host', streamId: 'main' }];
    const component = fixture.componentInstance;

    await component.reveal(entries[0]);
    await waitFor(() => component.virtualizer.getVirtualItems()[0]?.key === `${projectStreamId}:project`);

    await component.reveal(hostEntries[0]);
    await waitFor(() => component.virtualizer.getVirtualItems()[0]?.key === 'main:host');
    expect(fixture.nativeElement.querySelector('.item.focused').textContent).toContain('host output');
  });

  it('已清空的目标不重写旧错误，回到当前日志尾部', async () => {
    const component = fixture.componentInstance;
    const oldTarget = entries[80];
    await component.clear();
    entries.push({ title: 'current', detail: 'new output', timestamp: 5000 });
    await component.reveal(oldTarget);
    await waitFor(() => fixture.nativeElement.querySelector('.item .text')?.textContent === 'new output');
    expect(component.logList()).toEqual(entries);
    expect(fixture.nativeElement.querySelector('.item.focused')).toBeNull();
  });

  it('从 Coder 工程日志定位宿主记录，原流的后续输出保持分开，并能返回工程', async () => {
    const component = fixture.componentInstance;
    await component.reveal(hostEntries[80]);
    await waitFor(focusedRowIsAtTop);
    expect(fixture.nativeElement.querySelector('.item.focused').textContent).toContain('Original host error EACCES');
    expect(component.logList().every(item => item.streamId === 'main')).toBeTrue();
    expect(reads.calls.allArgs().some(([options, streamId]) => options.mode === 'before' && streamId === 'main')).toBeTrue();

    entries.push({ streamId: 'coder-a', detail: 'project output while inspecting host' });
    updates.next(entries.at(-1)!);
    hostEntries.push({ streamId: 'main', detail: 'host output while inspecting host' });
    updates.next(hostEntries.at(-1)!);
    await waitFor(() => component.logList().at(-1)?.detail === 'host output while inspecting host');
    expect(focusedRowIsAtTop()).toBeTrue();
    fixture.nativeElement.querySelector('.log-source button').click();
    await waitFor(() => component.logList().at(-1)?.detail === 'project output while inspecting host');
    expect(fixture.nativeElement.querySelector('.item.focused')).toBeNull();
    expect(fixture.nativeElement.querySelector('.log-source')).toBeNull();
  });

  it('清空正在查看的宿主日志只清空该流，过期目标和工程切换都回到工程日志', async () => {
    const component = fixture.componentInstance;
    const target = hostEntries[80];
    await component.reveal(target);
    await component.clear();
    expect(clears).toHaveBeenCalledOnceWith('main');
    expect(component.logList().length).toBe(0);
    await component.reveal(target);
    expect(component.inspectingHostLog).toBeFalse();
    expect(component.logList().at(-1)).toEqual(entries.at(-1));

    hostEntries = [target];
    await component.reveal(target);
    expect(component.inspectingHostLog).toBeTrue();
    projectStreamId = 'coder-b';
    entries = [{ streamId: projectStreamId, detail: 'other project output' }];
    updates.next({});
    await waitFor(() => component.logList()[0]?.detail === 'other project output');
    expect(component.inspectingHostLog).toBeFalse();
    expect(fixture.nativeElement.querySelector('.item.focused')).toBeNull();
  });
});
