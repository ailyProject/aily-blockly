export interface IMenuItem {
  name?: string;
  text?: string;
  action?: string;
  type?: string;
  data?: any;
  icon?: string;
  color?: string;
  more?: string;
  ai?: boolean;
  sep?: boolean;
  state?: 'default' | 'doing' | 'done' | 'error' | 'warn' | 'running' | 'stopping';
  disabled?: boolean;
  dev?: boolean;
  router?: string[]; // 在指定路由中显示
  children?: IMenuItem[],
  extra?: any,
  check?: boolean,
  current?: boolean,
  tooltip?: string,
  hideChildrenArrow?: boolean,
  key?: string; // 用于标识编译和上传配置
  /** 行内操作按钮，如重命名/删除 */
  actions?: { icon: string; action: string; title?: string }[];
  /** 子菜单不使用单选勾选（如最近项目列表） */
  submenuNoRadio?: boolean;
}

export let HEADER_BTNS: IMenuItem[] = [
  {
    name: 'MENU.BUILD',
    text: 'F5',
    action: 'compile',
    data: { type: 'cmd', data: 'compile' },
    icon: 'fa-regular fa-check',
    type: 'act-btn',
    color: '#006adc',
    state: 'default',
    router: ['/main/blockly-editor', '/main/code-editor', '/main/code-editor-pro']
  },
  {
    name: 'MENU.RUN',
    text: 'F6',
    action: 'upload',
    data: { type: 'cmd', data: 'upload' },
    icon: 'fa-regular fa-play',
    type: 'act-btn',
    color: '#009600',
    state: 'default',
    router: ['/main/blockly-editor', '/main/code-editor', '/main/code-editor-pro']
  }
];


export let HEADER_BTNS_LINUX: IMenuItem[] = [
  {
    name: 'MENU.PLAY',
    text: 'F5',
    action: 'play',
    data: { type: 'cmd', data: 'play' },
    icon: 'fa-regular fa-play',
    type: 'act-btn',
    color: '#009600',
    state: 'default',
    router: ['/main/blockly-editor', '/main/code-editor', '/main/code-editor-pro']
  }
];


export let HEADER_MENU: IMenuItem[] = [
  {
    name: 'MENU.PROJECT_NEW',
    text: 'Ctrl + N',
    action: 'project-new',
    data: { type: 'project-new', path: 'project-new', windowClass: 'builtin', width: 820, height: 550 },
    icon: 'fa-light fa-file-circle-plus',
  },
  {
    name: 'MENU.PROJECT_OPEN',
    text: 'Ctrl + O',
    action: 'project-open',
    data: { type: 'project-open', data: 'project-open' },
    icon: 'fa-light fa-folder-open',
  },
  {
    name: 'PROJECT.LOCK_OPEN_COPY',
    action: 'project-open-as-copy',
    icon: 'fa-light fa-folder-plus',
  },
  {
    name: 'MENU.PROJECT_ADD',
    action: 'project-add',
    icon: 'fa-light fa-folder-plus',
    router: ['/main/code-editor-pro'],
  },
  /** 子项由 header 打开菜单时动态填充 */
  {
    name: 'MENU.RECENT_PROJECTS',
    action: 'recent-projects-root',
    icon: 'fa-light fa-clock-rotate-left',
    children: [],
    submenuNoRadio: true,
  },
  {
    name: 'MENU.PROJECT_SAVE',
    text: 'Ctrl/⌘ + S',
    action: 'project-save',
    data: { type: 'cmd', data: 'save' },
    icon: 'fa-light fa-file-circle-check',
    router: ['/main/blockly-editor', '/main/code-editor', '/main/code-editor-pro']
  },
  {
    name: 'MENU.PROJECT_SAVE_AS',
    text: 'Ctrl/⌘ + Shift + S',
    action: 'project-save-as',
    data: { type: 'cmd', data: 'save-as' },
    icon: 'fa-light fa-copy',
    router: ['/main/blockly-editor', '/main/code-editor', '/main/code-editor-pro']
  },
  {
    name: 'MENU.PROJECT_REPLACE_ABS',
    action: 'project-replace-abs',
    icon: 'fa-light fa-file-code',
    router: ['/main/blockly-editor'],
  },
  {
    name: 'PROJECT_SETTING_DIALOG.TITLE',
    action: 'project-settings',
    icon: 'fa-light fa-folder-bookmark',
    router: ['/main/code-editor-pro'],
  },
  {
    name: 'MENU.IMAGE_EXPORT',
    action: 'workspace-export-image',
    icon: 'fa-light fa-image',
    router: ['/main/blockly-editor']
  },
  {
    name: 'MENU.OPEN_IN_EXPLORER',
    action: 'project-open-by-explorer',
    data: { type: 'other', action: 'openByExplorer', data: 'project' },
    icon: 'fa-light fa-browser',
    router: ['/main/blockly-editor', '/main/code-editor', '/main/code-editor-pro']
  },
  {
    name: 'MENU.PROJECT_CLOSE',
    action: 'project-close',
    data: { type: 'cmd', data: 'close' },
    icon: 'fa-light fa-folder-closed',
    router: ['/main/blockly-editor', '/main/code-editor', '/main/code-editor-pro']
  },
  // {
  //   name: 'MENU.CODE_EXPORT',
  //   action: 'code-export',
  //   icon: 'fa-light fa-square-code',
  // },
  {
    sep: true,
  },
  {
    name: 'MENU.SETTINGS',
    action: 'settings-open',
    data: { type: 'window', path: 'settings', windowClass: 'builtin', width: 700, height: 550 },
    icon: 'fa-light fa-gear',
  },
  {
    name: 'MENU.UPDATE',
    action: 'check-update',
    icon: 'fa-light fa-cloud-arrow-down',
  },
  {
    sep: true,
  },
  {
    name: 'MENU.PROJECT_HUB',
    action: 'example-open',
    icon: 'fa-light fa-album-collection',
  },
  {
    name: 'MENU.FEEDBACK',
    action: 'feedback',
    icon: 'fa-light fa-messages-question',
  },
  {
    name: 'MENU.GITHUB',
    action: 'browser-open',
    data: { type: 'other', action: 'openByBrowser', url: 'https://github.com/ailyProject/aily-blockly' },
    icon: 'fa-brands fa-github-alt',
  },
  {
    name: 'MENU.ABOUT',
    action: 'browser-open',
    data: { type: 'other', action: 'openByBrowser', url: 'https://aily.pro' },
    icon: 'fa-light fa-globe-pointer',
  },
  {
    sep: true,
  },
  {
    name: 'MENU.EXIT',
    action: 'app-exit',
    data: { type: 'other', action: 'exitApp' },
    icon: 'fa-light fa-xmark',
  },
];

export let GUIDE_MENU: IMenuItem[] = [
  {
    name: 'MENU.PROJECT_NEW',
    action: 'project-new',
    data: { type: 'project-new', path: 'project-new', windowClass: 'builtin', width: 820, height: 550 },
    icon: 'fa-light fa-file-circle-plus',
  },
  {
    name: 'MENU.PROJECT_OPEN',
    action: 'project-open',
    data: { type: 'explorer', data: 'project-open' },
    icon: 'fa-light fa-folder-open',
  },
  // {
  //   name: 'MENU.USER_MANUAL',
  //   action: 'browser-open',
  //   data: { type: 'other', action: 'openByBrowser', url: 'https://aily.pro/doc' },
  //   icon: 'fa-light fa-book-open-cover',
  // },
  {
    name: 'MENU.PROJECT_HUB',
    action: 'playground-open',
    data: { type: 'other', action: 'openByBrowser', url: 'https://aily.pro' },
    icon: 'fa-light fa-album-collection',
  }
];


export let FOOTER_BTNS: IMenuItem[] = [
  {
    name: 'MENU.PROJECT_NEW',
    text: 'MAIN_WINDOW.LOG_TAB',
    action: 'log-open',
    icon: 'fa-light fa-square-list',
  },
  {
    name: 'MENU.TERMINAL',
    text: 'MAIN_WINDOW.TERMINAL_TAB',
    action: 'terminal-open',
    icon: 'fa-light fa-square-terminal',
  }
]
