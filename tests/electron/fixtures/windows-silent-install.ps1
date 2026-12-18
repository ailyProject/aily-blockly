#Requires -RunAsAdministrator
param(
    [Parameter(Mandatory)][string]$Installer,
    [Parameter(Mandatory)][string]$Name,
    [Parameter(Mandatory)][guid]$Id
)
$ErrorActionPreference = 'Stop'

# Keep even a truncated path inside a fresh test directory.
if ($Installer -notmatch '^[A-Za-z]:[\\/]' -or $Name.IndexOfAny([IO.Path]::GetInvalidFileNameChars()) -ge 0) {
    throw 'Expected an absolute installer path and a single product name.'
}
$root = Join-Path ([IO.Path]::GetPathRoot($Installer)) "aily-nsis-$Id"
$key = "HKLM:\Software\$Id"
$uninstall = "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$Id"
$desktop = Join-Path ([Environment]::GetFolderPath('CommonDesktopDirectory')) "$Name.lnk"
$menu = Join-Path ([Environment]::GetFolderPath('CommonPrograms')) "$Name.lnk"
$personal = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) "$Name.lnk"
$renamed = Join-Path ([Environment]::GetFolderPath('CommonDesktopDirectory')) "$Name renamed.lnk"
$links = @($desktop, $menu, $personal, $renamed)
$shell = New-Object -ComObject WScript.Shell
foreach ($entry in @($root, $key, $uninstall, "HKCU:\Software\$Id", "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$Id") + $links) {
    if (Test-Path -LiteralPath $entry) { throw "Test path already in use: $entry" }
}

function Invoke-SilentInstaller([string]$File, [string]$Arguments) {
    $process = Start-Process -FilePath $File -ArgumentList $Arguments -PassThru -Wait
    if ($process.ExitCode -ne 0) { throw "$File exited with $($process.ExitCode)" }
}

function Assert-Installed([string]$target, [string]$fallback) {
    $actual = (Get-ItemProperty $key).InstallLocation
    if ($actual -ne $target -or !(Test-Path -LiteralPath "$target\$Name.exe") -or (Test-Path -LiteralPath "$fallback\$Name.exe")) {
        throw "Expected '$target', got '$actual'"
    }
    $record = Get-ItemProperty $uninstall
    if (!$record.UninstallString.Contains("$target\Uninstall $Name.exe") -or
        !$record.DisplayIcon.StartsWith("$target\$Name.exe")) {
        throw 'Wrong uninstall command or display icon'
    }
    if ($shell.CreateShortcut($menu).TargetPath -ne "$target\$Name.exe") { throw "Wrong Start menu shortcut: $menu" }
}

function Test-DesktopUpgrade([string]$target, [string]$fallback, [string[]]$expected) {
    $before = @{}
    foreach ($link in $expected) { $before[$link] = (Get-FileHash -LiteralPath $link).Hash }
    # Electron passes /D and its value as one quoted argv entry for paths containing spaces.
    Invoke-SilentInstaller $Installer ('--updated /S "/D=' + $target + '"')
    Assert-Installed $target $fallback
    foreach ($link in $desktop, $personal, $renamed) {
        if ($before.ContainsKey($link)) {
            if ((Get-FileHash -LiteralPath $link).Hash -ne $before[$link]) { throw "Upgrade changed $link" }
        } elseif (Test-Path -LiteralPath $link) {
            throw "Upgrade recreated $link"
        }
    }
}

function Test-Installation([string]$target, [string[]]$commands, [string]$fallback, [switch]$TestDesktop) {
    New-Item -ItemType Directory -Path $root | Out-Null
    $foreignHash = $null
    try {
        foreach ($arguments in $commands) {
            Invoke-SilentInstaller $Installer $arguments
            Assert-Installed $target $fallback
            if ($shell.CreateShortcut($desktop).TargetPath -ne "$target\$Name.exe") { throw "Wrong desktop shortcut: $desktop" }
        }
        if ($TestDesktop) {
            # Neither an inferred old folder nor the first-install default is
            # permission to continue without an interactive confirmation.
            if (![Environment]::UserInteractive) {
                $stamp = (Get-Item -LiteralPath "$target\$Name.exe").CreationTimeUtc
                $command = (Get-ItemProperty $uninstall).UninstallString
                Remove-ItemProperty -LiteralPath $key -Name InstallLocation
                try {
                    foreach ($suggestion in 'previous', 'default') {
                        if ($suggestion -eq 'default') {
                            Remove-ItemProperty -LiteralPath $uninstall -Name UninstallString
                        }
                        $process = Start-Process -FilePath $Installer -ArgumentList '--updated /S' -PassThru
                        if (!$process.WaitForExit(30000)) {
                            $process.Kill()
                            throw 'Unattended update waited for an invisible prompt'
                        }
                        if ($process.ExitCode -ne 1459 -or (Get-ItemProperty $key).InstallLocation -or
                            (Get-Item -LiteralPath "$target\$Name.exe").CreationTimeUtc -ne $stamp) {
                            throw "Unattended recovery did not stop safely, exit code $($process.ExitCode)"
                        }
                        Write-Output "Unattended update stopped with $($process.ExitCode) for the $suggestion folder"
                    }
                } finally {
                    Set-ItemProperty -LiteralPath $key -Name InstallLocation -Value $target
                    Set-ItemProperty -LiteralPath $uninstall -Name UninstallString -Value $command
                }
            }

            # Simulate a user-created second launcher with custom arguments.
            $link = $shell.CreateShortcut($personal)
            $link.TargetPath = "$target\$Name.exe"
            $link.Arguments = '--preserve-test-arguments'
            $link.Save()
            Test-DesktopUpgrade $target $fallback @($desktop, $personal)
            Remove-Item -LiteralPath $personal
            Move-Item -LiteralPath $desktop -Destination $renamed
            Test-DesktopUpgrade $target $fallback @($renamed)
            Move-Item -LiteralPath $renamed -Destination $personal
            Test-DesktopUpgrade $target $fallback @($personal)
            Remove-Item -LiteralPath $personal
            Test-DesktopUpgrade $target $fallback @()

            # Never adopt or delete an unrelated public launcher just because its name matches.
            $link = $shell.CreateShortcut($desktop)
            $link.TargetPath = "$env:SystemRoot\System32\notepad.exe"
            $link.Save()
            $foreignHash = (Get-FileHash -LiteralPath $desktop).Hash
            Test-DesktopUpgrade $target $fallback @($desktop)
        }
    } finally {
        if (Test-Path $key) {
            $location = (Get-ItemProperty $key).InstallLocation
            if ($location -notin @($target, $fallback)) { throw "Unexpected installation outside test directory: $location" }
            Invoke-SilentInstaller "$location\Uninstall $Name.exe" '/S /allusers'
        }
        if ($foreignHash) {
            if ((Get-FileHash -LiteralPath $desktop).Hash -ne $foreignHash) { throw "Uninstall changed $desktop" }
            Remove-Item -LiteralPath $desktop
        }
        foreach ($entry in @($key, $uninstall) + $links) {
            if (Test-Path -LiteralPath $entry) { throw "Uninstall left behind: $entry" }
        }
        Remove-Item -LiteralPath $root -Recurse -Force
    }
}

# Standard NSIS syntax, an older client's update without /D, then desktop variants.
$spaced = "$root\Program Files\$Name"
try {
    Test-Installation $spaced @("/S /allusers /D=$spaced", '--updated /S') "$root\Program" -TestDesktop
} finally {
    # Only the links that this fixture moved/created outside the installer's control.
    foreach ($entry in $personal, $renamed) {
        if (Test-Path -LiteralPath $entry) { Remove-Item -LiteralPath $entry }
    }
}
# Older deployment scripts can pass additional switches after the directory.
$plain = "$root\Plain"
Test-Installation $plain "/S /D=$plain /allusers" "$plain allusers"
Test-Installation $plain "/S /D=$plain --updated" "$plain --updated"
