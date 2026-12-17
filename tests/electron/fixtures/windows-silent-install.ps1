#Requires -RunAsAdministrator
param(
    [Parameter(Mandatory)][string]$Installer,
    [Parameter(Mandatory)][string]$Name,
    [Parameter(Mandatory)][guid]$Id
)
$ErrorActionPreference = 'Stop'

# Keep even a truncated path inside a fresh test directory.
$root = Join-Path ([IO.Path]::GetPathRoot($Installer)) "aily-nsis-$Id"
$target = "$root\Program Files\$Name"
$partial = "$root\Program"
$key = "HKLM:\Software\$Id"
$uninstall = "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$Id"
$links = 'CommonDesktopDirectory', 'CommonPrograms' | ForEach-Object {
    Join-Path ([Environment]::GetFolderPath($_)) "$Name.lnk"
}
$shell = New-Object -ComObject WScript.Shell
foreach ($entry in @($root, $key, $uninstall, "HKCU:\Software\$Id") + $links) {
    if (Test-Path -LiteralPath $entry) { throw "Test path already in use: $entry" }
}

function Invoke-SilentInstaller([string]$File, [string]$Arguments) {
    $process = Start-Process -FilePath $File -ArgumentList $Arguments -PassThru -Wait
    if ($process.ExitCode -ne 0) { throw "$File exited with $($process.ExitCode)" }
}

New-Item -ItemType Directory -Path $root | Out-Null
try {
    # NSIS takes the entire unquoted tail after /D=.
    foreach ($arguments in @("/S /allusers /D=$target", '/S /allusers --updated')) {
        Invoke-SilentInstaller $Installer $arguments
        $actual = (Get-ItemProperty $key).InstallLocation
        if ($actual -ne $target -or !(Test-Path "$target\$Name.exe") -or (Test-Path $partial)) {
            throw "Expected '$target', got '$actual' for $arguments"
        }
        $record = Get-ItemProperty $uninstall
        if (!$record.UninstallString.Contains("$target\Uninstall $Name.exe") -or
            !$record.DisplayIcon.StartsWith("$target\$Name.exe")) {
            throw 'Wrong uninstall command or display icon'
        }
        foreach ($link in $links) {
            if ($shell.CreateShortcut($link).TargetPath -ne "$target\$Name.exe") { throw "Wrong shortcut: $link" }
        }
    }
} finally {
    if (Test-Path $key) {
        $location = (Get-ItemProperty $key).InstallLocation
        if ($location -notin @($target, $partial)) { throw "Unexpected installation outside test directory: $location" }
        Invoke-SilentInstaller "$location\Uninstall $Name.exe" '/S /allusers'
    }
    foreach ($entry in @($key, $uninstall) + $links) {
        if (Test-Path -LiteralPath $entry) { throw "Uninstall left behind: $entry" }
    }
    Remove-Item -LiteralPath $root -Recurse -Force
}
