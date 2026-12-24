# 开发人员须知  

## 软件框架
软件主体使用electron开发，渲染端使用angular开发  

## 开发文档协作

需求、架构、实现说明和接口协议维护在 [aily-blockly-docs](https://github.com/ailyProject/aily-blockly-docs)。开始修改功能前，从该仓库的 `docs/目录.md` 查找对应说明并核对当前源码；修改软件行为时，在同一任务中同步相关文档，两个仓库分别提交并记录关联源码 commit。

文档仓库可按需单独克隆，普通运行和构建无需它。克隆、更新、检索及提交方式见 [文档仓库管理与使用](DOCUMENTATION.md)，不要在主软件中恢复原 `docs/`、`contracts/` 或 `.draft/` 目录。

## 开发&&打包  

**依赖安装**
```
git clone https://github.com/ailyProject/aily-blockly.git
cd aily-blockly
npm i
cd electron
npm i
```  

Blockly 核心从 npm 安装：[aily-project-blockly@1.0.5](https://www.npmjs.com/package/aily-project-blockly)，
上游基线和运行时版本为 13.3.0。宿主使用 `blockly: npm:aily-project-blockly@1.0.5` 别名，
现有 `blockly` 导入保持不变；npm/pnpm override 让插件共用同一核心。
本地 tarball、补丁快照和源码同步入口已移除，无需邻接核心源码仓库。
复现锁定依赖可在宿主根目录执行 `npm ci` 或 `pnpm install --frozen-lockfile`。

**开发环境配置**

- 支持 Windows x64、macOS ARM64。其他架构在资源补齐前会明确报错。
- 开发启动和 E2E 会按 `electron/child-resources.lock.json` 从 `https://dl.aily.pro/child/` 下载当前平台的 Node、7z、rg、probe-rs，并校验 SHA-256。
- `npm run electron:coder` 还会准备 `child/aily-coder-editor.tgz` 和 `.json`，供编辑器首次安装使用。
- 原始资源缓存于 `.aily/child-cache`；缓存校验通过后无需联网。归档准备到 `child/windows` 或 `child/macos`，7z/rg 同时准备到 `child` 根目录，随后启动时解压组件。
- 可运行 `npm run prepare:child` 提前准备资源；`npm run prepare:child -- --platform darwin --arch arm64 --dry-run` 只查看目标资源。`setup:external-tools` 使用同一入口。


**electron运行**
```
npm run electron
```

**Windows 独立仿真版**

准备好 `aily-blockly`、`aily-simulator` 和支持仿真编译的 `aily-builder` 三个仓库的开发依赖后，在主仓库根目录执行

```sh
npm run build:sim:win
```

默认从同级目录读取后两个仓库，也可以设置 `AILY_SIMULATOR_SOURCE_ROOT` 和 `AILY_BUILDER_SOURCE_ROOT`。脚本使用当前源码，生成 `dist/aily-blockly-sim-<版本>-win-x64.zip`。解压到可写目录，运行 `aily Blockly Sim.exe`。同版本重新构建会在 ZIP 校验通过后替换旧包。

**electron打包**
```
npm run build
```
打包需要开启windows的开发者模式
打包后生成的安装包在路径为dist\aily-blockly

所有打包入口共用 `afterPack` hook，按目标平台和架构从同一缓存准备资源到产物的 `resources/child`。下载或校验失败会终止打包，安装包继续内置工具。`npm run build:coder` 额外下载编辑器的 `.tgz` 和 `.json` 配对文件；Coder 开发与打包共用这套编辑器资源。

本地 Windows x64 打包直接复用 `electron/native/windows-process/x64/` 中的 `aily-job.node`、`aily-job-launcher.exe` 和 `runtime.json`。运行 `npm run prepare:windows-process` 可单独校验。打包前检查源码和构建脚本指纹、SSE2 审计记录、文件哈希及 PE 类型，通过后复制到 `.aily/windows-process-runtime/x64`。文件缺失、过期或校验失败会中止打包，不会下载工具链或自动编译。打包后继续检查 ASAR 解包标记与文件完整性，并在 Windows 上用打包后的 Electron 验证原生模块加载和任务树回收。macOS 包不携带这些 Windows 文件。

GitHub Actions 的 Windows 发布任务在 `beforePack` 读取 `GITHUB_ACTIONS=true`，从当前检出的源码重新编译到打包暂存目录。编译或校验失败时终止发布，不回退到预编译文件，也不修改仓库中的文件。

修改 `job.cc`、`launcher.cc` 或 `scripts/build-windows-process-runtime.cjs` 后，在装有 Visual Studio C++ 桌面开发工具、Windows SDK 和配套 Clang 的 Windows x64 机器上运行 `npm run rebuild:windows-process`。该命令会编译并审计两个目标文件，通过后替换仓库中的三个文件。Node-API 头文件由 `node-gyp` 准备，也可用 `NODE_INCLUDE_DIR` 指定。请将更新后的三个文件与源码一起提交。

当前 macOS 仅支持 ARM64；打包可使用 `npm run build -- --mac --arm64`。现有 `build:mac`（同时包含 x64）及 `build:mac:universal` 在缺少对应资源时会失败。


## 相关目录

### /child  
内为程序必须的组件：
1. node：程序使用npm和node进行包管理和执行必要脚本，该npm中添加了npmrc文件，用以指向到aily blockly仓库
2. 7za/7zz：为了减少部分包的大小，我们使用7z极限压缩来降低部分包（如编译器）的大小
3. rg、probe-rs：文本搜索和硬件调试工具

`child/scripts` 源码继续随 Git 和安装包发布；aily-builder、linter、connector 继续通过 npm 管理。

### /build  
该部分是安装/卸载程序的脚本。
在安装应用时，安装程序会将`child\node-v22.19.0-win-x64.7z`解压到`child\node`。  

### /src/app/editors/blockly-editor/components/blockly/plugins
blockly相关插件

### /src/app/editors/blockly-editor/components/blockly/custom-field
自定义的特殊block
