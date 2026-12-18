'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');

const builderVersion = '25.1.8';
const extractTemplateHash = 'e4174388a0f7a1df0b85a0742aa1ea7a4b2b18f9f29dccd6ef10a66212f68148';
const extractTemplate = path.join('include', 'extractAppPackage.nsh');
const copyRecovery = [
  '',
  '  LoopExtract7za:',
  '    IntOp $R1 $R1 + 1',
  '    ClearErrors',
  '    CopyFiles /SILENT "$PLUGINSDIR\\7z-out\\*" $OUTDIR',
  '    IfErrors 0 DoneExtract7za',
  '',
  '    DetailPrint "$(ailyInstallCopyFailed)"',
  '    ${If} $R1 >= 5',
  '      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(ailyInstallCopyFailed)" /SD IDCANCEL IDRETRY RetryExtract7za',
  '      SetErrorLevel 2',
  '      Quit',
  '',
  '      RetryExtract7za:',
  '        StrCpy $R1 0',
  '    ${EndIf}',
  '',
  '    Sleep 1000',
  '    Goto LoopExtract7za',
  '',
].join('\n');
const installerMessages = `

ailyConfirmInstallDirectory:
  en: |-
    We couldn't verify the previous installation folder. Confirm where to install the update, or cancel to keep the current installation.
  zh_CN: |-
    无法确认原安装位置。请核对或选择更新目录，点击“安装”继续。取消将保留当前安装。
  zh_TW: |-
    無法確認原安裝位置。請核對或選擇更新目錄，按一下「安裝」繼續。取消將保留目前的安裝。

ailySuggestInstallDirectory:
  en: |-
    We couldn't find the previous installation. The default folder is shown below. To update in place, browse to the original folder. Click Install to continue.
  zh_CN: |-
    未找到原安装位置，已填入默认目录。如果之前安装在其他位置，请点击“浏览”选择原目录。确认后点击“安装”。
  zh_TW: |-
    找不到原安裝位置，已填入預設資料夾。如果先前安裝在其他位置，請按一下「瀏覽」選擇原資料夾。確認後按一下「安裝」。

ailyInstallCopyFailed:
  en: |-
    Could not write the application files to:
    $OUTDIR
    Check for files in use, directory permissions, and free disk space before retrying.
  zh_CN: |-
    无法将应用文件写入以下目录：
    $OUTDIR
    请检查文件占用、目录写入权限和磁盘剩余空间，然后重试。
  zh_TW: |-
    無法將應用程式檔案寫入以下目錄：
    $OUTDIR
    請檢查檔案占用、目錄寫入權限與磁碟剩餘空間，然後重試。
`;

function patchTemplate(directory, file, expected, transform) {
  const target = path.join(directory, file);
  const source = fs.readFileSync(target, 'utf8');
  if (createHash('sha256').update(source).digest('hex') !== expected) {
    throw new Error(`Review the Windows NSIS upgrade patch for ${file}`);
  }
  fs.writeFileSync(target, transform(source));
}

let prepared = false;

module.exports = function prepareWindowsNsis({ targetPresentableName }) {
  if (targetPresentableName !== 'nsis' || prepared) return;

  const requireBuilder = createRequire(require.resolve('electron-builder/package.json'));
  const version = requireBuilder('app-builder-lib/package.json').version;
  const nsis = requireBuilder('app-builder-lib/out/targets/nsis/nsisUtil');
  const source = nsis.nsisTemplatesDir;
  const template = fs.readFileSync(path.join(source, extractTemplate), 'utf8');
  const hash = createHash('sha256').update(template).digest('hex');
  if (version !== builderVersion || hash !== extractTemplateHash) {
    throw new Error(`Review the Windows NSIS file-copy patch for app-builder-lib ${version} (${hash})`);
  }

  const from = template.indexOf('\n  LoopExtract7za:');
  const to = template.indexOf('\n  DoneExtract7za:', from);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'aily-nsis-'));
  try {
    fs.cpSync(source, directory, { recursive: true });
    fs.writeFileSync(path.join(directory, extractTemplate), template.slice(0, from) + copyRecovery + template.slice(to));
    fs.appendFileSync(path.join(directory, 'messages.yml'), installerMessages);

    // Keep the original directory page and its validation/browse controls.
    patchTemplate(directory, 'assistedInstaller.nsh', '8aa1230e9717b428664d613fcc5c6a060883410b34cb7853b517fe11b4ee0a76', text =>
      text.replace('!insertmacro skipPageIfUpdated\n    !insertmacro MUI_PAGE_DIRECTORY', [
        '!define MUI_PAGE_CUSTOMFUNCTION_PRE ailyDirectoryPre',
        '    !define MUI_PAGE_CUSTOMFUNCTION_SHOW ailyDirectoryShow',
        '    !insertmacro MUI_PAGE_DIRECTORY',
      ].join('\n')).replace('Function instFilesPre', [
        'Function instFilesPre',
        // A valid installation can have a custom folder name with no product suffix.
        '      StrCmp "$INSTDIR" "$ailyOriginalDir" 0 +2',
        '      Return',
      ].join('\n')));

    // An old uninstaller re-reads the same suspect registry values. Never run
    // it during recovery, even after the user confirms the destination.
    patchTemplate(directory, 'installSection.nsh', '74c4dbb4163cdd90ca4850b75d304e916235c882d6af7b5cdad63bffbc977072', text =>
      text.replace(/!insertmacro uninstallOldVersion SHELL_CONTEXT[\s\S]*?(?=SetOutPath \$INSTDIR)/, [
        '${if} $ailySkipOldUninstall == "true"',
        '  ${if} $ailyUpgradeInPlace != "true"',
        '    StrCpy $keepShortcuts "false"',
        '  ${endif}',
        '${else}',
        // Both products are per-machine. Never launch a second, unverified
        // per-user uninstaller using the elevated installer's privileges.
        '  !insertmacro uninstallOldVersion SHELL_CONTEXT',
        '  !insertmacro handleUninstallResult SHELL_CONTEXT',
        '${endif}',
        '',
      ].join('\n')));
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }

  // Use a private template tree so concurrent builds and the installed dependency remain untouched.
  nsis.nsisTemplatesDir = directory;
  prepared = true;
  process.once('exit', () => fs.rmSync(directory, { recursive: true, force: true }));
};
