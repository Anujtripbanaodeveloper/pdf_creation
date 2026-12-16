# Puts a "BookNtravel Customer Copy" shortcut on the desktop. Run it again if the project folder moves.
#   powershell -NoProfile -ExecutionPolicy Bypass -File app\install-shortcut.ps1
$ErrorActionPreference = 'Stop'
$app = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $app
$desktop = [Environment]::GetFolderPath('Desktop')
$link = Join-Path $desktop 'BookNtravel Customer Copy.lnk'

$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($link)
$shortcut.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
$shortcut.Arguments = '"' + (Join-Path $app 'start.vbs') + '"'
$shortcut.WorkingDirectory = $root
$shortcut.IconLocation = (Join-Path $app 'icon.ico') + ',0'
$shortcut.Description = 'Make branded customer copies of supplier e-tickets'
$shortcut.Save()
Write-Output "Shortcut created: $link"
