$ErrorActionPreference = 'Stop'

$ProjectDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$MainPy     = Join-Path $ProjectDir 'main.py'
$IconFile   = Join-Path $ProjectDir 'app\assets\inkflow.ico'
$PythonwExe = Join-Path $env:LOCALAPPDATA 'Programs\Python\Python312\pythonw.exe'

if (-not (Test-Path $PythonwExe)) {
    $pyCmd = Get-Command pythonw -ErrorAction SilentlyContinue
    if ($pyCmd) {
        $PythonwExe = $pyCmd.Source
    } else {
        $PythonwExe = (Get-Command python).Source
    }
}

$WshShell = New-Object -ComObject WScript.Shell

# 1. 在项目目录内生成一份快捷方式备份
$LocalLnk = Join-Path $ProjectDir 'InkFlow 手写笔记.lnk'
$ShortcutLocal = $WshShell.CreateShortcut($LocalLnk)
$ShortcutLocal.TargetPath = $PythonwExe
$ShortcutLocal.Arguments = "`"$MainPy`""
$ShortcutLocal.WorkingDirectory = $ProjectDir
$ShortcutLocal.IconLocation = "$IconFile,0"
$ShortcutLocal.Description = 'InkFlow 极简手写笔记与 PDF 批注'
$ShortcutLocal.Save()
Write-Output "Created project shortcut: $LocalLnk"

# 2. 在系统桌面与开始菜单程序目录创建快捷方式
$DesktopDir = [Environment]::GetFolderPath('Desktop')
if ([string]::IsNullOrWhiteSpace($DesktopDir)) {
    $DesktopDir = Join-Path $env:USERPROFILE 'Desktop'
}

if (Test-Path $DesktopDir) {
    $DesktopLnk = Join-Path $DesktopDir 'InkFlow 手写笔记.lnk'
    $ShortcutDesktop = $WshShell.CreateShortcut($DesktopLnk)
    $ShortcutDesktop.TargetPath = $PythonwExe
    $ShortcutDesktop.Arguments = "`"$MainPy`""
    $ShortcutDesktop.WorkingDirectory = $ProjectDir
    $ShortcutDesktop.IconLocation = "$IconFile,0"
    $ShortcutDesktop.Description = 'InkFlow 极简手写笔记与 PDF 批注'
    $ShortcutDesktop.Save()
    Write-Output "Created desktop shortcut: $DesktopLnk"
} else {
    throw "Desktop folder not accessible: $DesktopDir"
}

$StartMenuDir = [Environment]::GetFolderPath('Programs')
if (-not [string]::IsNullOrWhiteSpace($StartMenuDir) -and (Test-Path $StartMenuDir)) {
    $StartMenuLnk = Join-Path $StartMenuDir 'InkFlow 手写笔记.lnk'
    $ShortcutMenu = $WshShell.CreateShortcut($StartMenuLnk)
    $ShortcutMenu.TargetPath = $PythonwExe
    $ShortcutMenu.Arguments = "`"$MainPy`""
    $ShortcutMenu.WorkingDirectory = $ProjectDir
    $ShortcutMenu.IconLocation = "$IconFile,0"
    $ShortcutMenu.Description = 'InkFlow 极简手写笔记与 PDF 批注'
    $ShortcutMenu.Save()
    Write-Output "Created Start Menu shortcut: $StartMenuLnk"
}
