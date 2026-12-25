param(
    [string]$RouterExe = (Join-Path $PSScriptRoot '..\dist\chrome-router.exe'),
    [switch]$ShortcutOnly,
    [switch]$RegisterProtocol,
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'

$ProgId = 'ChromeFleetHTML'
$AppKey = 'HKCU:\Software\Clients\StartMenuInternet\ChromeFleetRouter'
$ClassesKey = "HKCU:\Software\Classes\$ProgId"
$RegisteredApps = 'HKCU:\Software\RegisteredApplications'
$DesktopShortcut = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Chrome Fleet.lnk'

if ($Uninstall) {
    Remove-Item -Path $ClassesKey -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -Path $AppKey -Recurse -Force -ErrorAction SilentlyContinue
    Remove-ItemProperty -Path $RegisteredApps -Name 'Chrome Fleet Router' -ErrorAction SilentlyContinue
    Remove-Item -Path $DesktopShortcut -Force -ErrorAction SilentlyContinue
    Write-Output "Uninstalled Chrome Fleet Router registry entries and desktop shortcut."
    return
}

if (-not (Test-Path $RouterExe)) {
    throw "chrome-router.exe not found at $RouterExe. Run windows\build-router.ps1 first."
}
$ResolvedExe = (Resolve-Path $RouterExe).Path

# Create Desktop shortcut (icon falls back to Chrome if installed)
$ChromeIcon = @(
    'C:\Program Files\Google\Chrome\Application\chrome.exe',
    'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe',
    (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
) | Where-Object { Test-Path $_ } | Select-Object -First 1

$Wsh = New-Object -ComObject WScript.Shell
$Shortcut = $Wsh.CreateShortcut($DesktopShortcut)
$Shortcut.TargetPath = $ResolvedExe
$Shortcut.WorkingDirectory = Split-Path -Parent $ResolvedExe
$Shortcut.Description = 'Chrome Fleet — Zero-prompt multi-account profile picker'
if ($ChromeIcon) {
    $Shortcut.IconLocation = "$ChromeIcon,0"
}
$Shortcut.Save()
Write-Output "Created Desktop shortcut: $DesktopShortcut"

if ($ShortcutOnly -or -not $RegisterProtocol) {
    Write-Output "Tip: Re-run with -RegisterProtocol to register Chrome Fleet Router as a selectable Default Browser in Windows Settings (HKCU only, no admin required)."
    return
}

# Register per-user HKCU URL handler so user can pick it in Windows Settings -> Default apps
New-Item -Path "$ClassesKey\DefaultIcon" -Force | Out-Null
New-Item -Path "$ClassesKey\shell\open\command" -Force | Out-Null
Set-ItemProperty -Path $ClassesKey -Name '(Default)' -Value 'Chrome Fleet HTML Document'
$IconTarget = if ($ChromeIcon) { $ChromeIcon } else { $ResolvedExe }
Set-ItemProperty -Path "$ClassesKey\DefaultIcon" -Name '(Default)' -Value "`"$IconTarget`",0"
Set-ItemProperty -Path "$ClassesKey\shell\open\command" -Name '(Default)' -Value "`"$ResolvedExe`" --single-argument %1"

New-Item -Path "$AppKey\Capabilities\URLAssociations" -Force | Out-Null
New-Item -Path "$AppKey\shell\open\command" -Force | Out-Null
Set-ItemProperty -Path $AppKey -Name '(Default)' -Value 'Chrome Fleet Router'
Set-ItemProperty -Path "$AppKey\Capabilities" -Name 'ApplicationName' -Value 'Chrome Fleet Router'
Set-ItemProperty -Path "$AppKey\Capabilities" -Name 'ApplicationDescription' -Value 'Routes clicked links to the most recently active Chrome Fleet profile.'
Set-ItemProperty -Path "$AppKey\Capabilities\URLAssociations" -Name 'http' -Value $ProgId
Set-ItemProperty -Path "$AppKey\Capabilities\URLAssociations" -Name 'https' -Value $ProgId
Set-ItemProperty -Path "$AppKey\shell\open\command" -Name '(Default)' -Value "`"$ResolvedExe`""
Set-ItemProperty -Path $RegisteredApps -Name 'Chrome Fleet Router' -Value 'Software\Clients\StartMenuInternet\ChromeFleetRouter\Capabilities'

Write-Output "Registered per-user handler '$ProgId'. Open Windows Settings -> Apps -> Default apps -> Chrome Fleet Router to set HTTP/HTTPS."
