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
$personalMenu = Join-Path ([Environment]::GetFolderPath('Programs')) "$Name.lnk"
$renamed = Join-Path ([Environment]::GetFolderPath('CommonDesktopDirectory')) "$Name renamed.lnk"
$links = @($desktop, $menu, $personal, $personalMenu, $renamed)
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

function Assert-RecoveryStopped([string]$reason, [string]$target, [string]$fallback) {
    $stamp = (Get-Item -LiteralPath "$target\$Name.exe").CreationTimeUtc
    $before = (Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue).InstallLocation
    $process = Start-Process -FilePath $Installer -ArgumentList '--updated /S' -PassThru
    if (!$process.WaitForExit(30000)) {
        $process.Kill()
        throw "Unattended update waited for an invisible prompt for $reason"
    }
    $after = (Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue).InstallLocation
    if ($process.ExitCode -ne 1459 -or $before -ne $after -or
        (Get-Item -LiteralPath "$target\$Name.exe").CreationTimeUtc -ne $stamp -or
        (Test-Path -LiteralPath "$fallback\$Name.exe")) {
        throw "Unattended recovery failed for $reason, exit code $($process.ExitCode)"
    }
    Write-Output "Unattended update stopped with $($process.ExitCode) for $reason"
}

function Test-LocationRecovery([string]$target, [string]$fallback) {
    $record = Get-ItemProperty $uninstall
    $desktopOwned = (Get-ItemProperty $key).AilyDesktopOwned
    $fields = 'UninstallString', 'QuietUninstallString', 'DisplayIcon'
    $savedDesktop = Join-Path $root 'desktop.bak'
    $savedMenu = Join-Path $root 'menu.bak'
    try {
        # Isolate each source. Copying the original .lnk preserves its product
        # AppUserModelID even when the user moved or renamed the shortcut.
        Move-Item -LiteralPath $desktop -Destination $savedDesktop
        Move-Item -LiteralPath $menu -Destination $savedMenu
        foreach ($source in 'UninstallString', 'InstallLocation', 'QuietUninstallString', 'DisplayIcon', 'client') {
            if ($source -ne 'InstallLocation') {
                Remove-ItemProperty -LiteralPath $key -Name InstallLocation
            }
            foreach ($field in $fields) {
                if ($field -ne $source) { Remove-ItemProperty -LiteralPath $uninstall -Name $field }
            }
            $arguments = '--updated /S'
            if ($source -eq 'client') { $arguments += ' "/D=' + $target + '"' }
            Invoke-SilentInstaller $Installer $arguments
            Assert-Installed $target $fallback
            $actual = Get-ItemProperty $uninstall
            foreach ($field in $fields) {
                if ($actual.$field -ne $record.$field) { throw "Failed to repair $field from $source" }
            }
            if (Test-Path -LiteralPath $desktop) { throw "Recreated desktop link for $source" }
            Remove-Item -LiteralPath $menu
            Write-Output "Recovered original location from $source"
        }

        Set-ItemProperty -LiteralPath $key -Name InstallLocation -Value $fallback
        Assert-RecoveryStopped 'conflicting registry paths' $target $fallback

        # Only the two fresh test GUID keys are removed. A personal shortcut
        # alone can suggest a folder to the wizard but cannot authorize a write.
        Remove-Item -LiteralPath $key, $uninstall
        Assert-RecoveryStopped 'unknown' $target $fallback
        # A user-created shortcut has the right name and target, but no product ID.
        $unmarked = $shell.CreateShortcut($desktop)
        $unmarked.TargetPath = "$target\$Name.exe"
        $unmarked.Save()
        try {
            Assert-RecoveryStopped 'unmarked public shortcut' $target $fallback
        } finally {
            Remove-Item -LiteralPath $desktop
        }
        foreach ($link in $personal, $personalMenu) {
            $original = if ($link -eq $personal) { $savedDesktop } else { $savedMenu }
            Copy-Item -LiteralPath $original -Destination $link
            try {
                Assert-RecoveryStopped "personal link $link" $target $fallback
                if ((Get-FileHash -LiteralPath $link).Hash -ne (Get-FileHash -LiteralPath $original).Hash) {
                    throw "Changed personal shortcut $link"
                }
            } finally {
                Remove-Item -LiteralPath $link
            }
        }
        foreach ($path in $key, $uninstall, $desktop, $menu) {
            if (Test-Path -LiteralPath $path) { throw "Unattended prompt created $path" }
        }

        foreach ($link in $menu, $renamed, $desktop) {
            if (Test-Path -LiteralPath $key) { Remove-Item -LiteralPath $key, $uninstall }
            $original = if ($link -eq $menu) { $savedMenu } else { $savedDesktop }
            Copy-Item -LiteralPath $original -Destination $link
            try {
                Invoke-SilentInstaller $Installer '--updated /S'
                Assert-Installed $target $fallback
                if (!(Test-Path -LiteralPath $link) -or $shell.CreateShortcut($link).TargetPath -ne "$target\$Name.exe") {
                    throw "Did not preserve public shortcut $link"
                }
                if ($link -ne $desktop -and (Test-Path -LiteralPath $desktop)) {
                    throw "Recreated desktop shortcut for $link"
                }
                Write-Output "Recovered original location from $link"
            } finally {
                if (Test-Path -LiteralPath $link) { Remove-Item -LiteralPath $link }
                if (Test-Path -LiteralPath $menu) { Remove-Item -LiteralPath $menu }
            }
        }
    } finally {
        # A failed recovery must still leave a usable uninstaller for teardown.
        foreach ($path in $key, $uninstall) {
            if (!(Test-Path -LiteralPath $path)) { New-Item -Path $path | Out-Null }
        }
        Set-ItemProperty -LiteralPath $key -Name InstallLocation -Value $target
        New-ItemProperty -LiteralPath $key -Name AilyDesktopOwned -PropertyType DWord -Value $desktopOwned -Force | Out-Null
        foreach ($field in $fields) { Set-ItemProperty -LiteralPath $uninstall -Name $field -Value $record.$field }
        if (Test-Path -LiteralPath $savedDesktop) { Move-Item -LiteralPath $savedDesktop -Destination $desktop -Force }
        if (Test-Path -LiteralPath $savedMenu) { Move-Item -LiteralPath $savedMenu -Destination $menu -Force }
    }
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

function Test-StaleDuplicate([string]$target, [string]$fallback) {
    # Use a real installer shortcut so the product ID survives the edit.
    # A user session with Explorer can clean up an ordinary personal copy.
    $missing = "$root\Gone"
    $publicHash = (Get-FileHash -LiteralPath $desktop).Hash
    $sessionId = (Get-Process -Id $PID).SessionId
    $hasShell = [Environment]::UserInteractive -and
        (Get-Process -Name explorer -ErrorAction SilentlyContinue | Where-Object SessionId -eq $sessionId)
    foreach ($arguments in '--custom-profile', '') {
        Copy-Item -LiteralPath $desktop -Destination $personal
        try {
            $copy = $shell.CreateShortcut($personal)
            $copy.TargetPath = "$missing\$Name.exe"
            $copy.WorkingDirectory = $missing
            $copy.IconLocation = "$missing\$Name.exe,0"
            $copy.Arguments = $arguments
            $copy.Save()
            $personalHash = (Get-FileHash -LiteralPath $personal).Hash
            Invoke-SilentInstaller $Installer '--updated /S'
            Assert-Installed $target $fallback
            if ((Get-FileHash -LiteralPath $desktop).Hash -ne $publicHash) { throw 'Changed active replacement link' }
            if ($arguments -or !$hasShell) {
                if ((Get-FileHash -LiteralPath $personal).Hash -ne $personalHash) { throw 'Changed protected duplicate' }
            } elseif (Test-Path -LiteralPath $personal) {
                throw 'Stale ordinary personal shortcut was not removed'
            }
        } finally {
            if (Test-Path -LiteralPath $personal) { Remove-Item -LiteralPath $personal }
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
            if (![Environment]::UserInteractive) { Test-LocationRecovery $target $fallback }
            Test-StaleDuplicate $target $fallback

            # A dangling copy must not take precedence over the active install.
            Copy-Item -LiteralPath $desktop -Destination $renamed
            $stale = $shell.CreateShortcut($renamed)
            $stale.TargetPath = "$root\Missing\$Name.exe"
            $stale.Save()
            Test-DesktopUpgrade $target $fallback @($desktop, $renamed)
            if ((Get-ItemProperty $key).AilyDesktopOwned -ne 1) { throw 'Lost ownership of the active desktop link' }
            Remove-Item -LiteralPath $renamed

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
    foreach ($entry in $personal, $personalMenu, $renamed) {
        if (Test-Path -LiteralPath $entry) { Remove-Item -LiteralPath $entry }
    }
}
# Older deployment scripts can pass additional switches after the directory.
$plain = "$root\Plain"
Test-Installation $plain "/S /D=$plain /allusers" "$plain allusers"
Test-Installation $plain "/S /D=$plain --updated" "$plain --updated"
