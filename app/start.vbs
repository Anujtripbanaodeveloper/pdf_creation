' Opens the BookNtravel Customer Copy window. The desktop shortcut runs this file.
' It starts app\server.mjs with Node (no console window); the server opens the window in Edge.
Option Explicit

Const TITLE = "BookNtravel Customer Copy"
Dim shell, fso, env, appDir, root, logFile, userPath, sysPath, code

Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
Set env = shell.Environment("Process")
appDir = fso.GetParentFolderName(WScript.ScriptFullName)
root = fso.GetParentFolderName(appDir)
logFile = shell.ExpandEnvironmentStrings("%APPDATA%") & "\BookNtravel Customer Copy\server.log"

' Read PATH from the registry too, so Node and Python installed after Windows started are found.
On Error Resume Next
userPath = shell.RegRead("HKCU\Environment\Path")
sysPath = shell.RegRead("HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment\Path")
On Error GoTo 0
env("PATH") = env("PATH") & ";" & shell.ExpandEnvironmentStrings(userPath) & ";" & shell.ExpandEnvironmentStrings(sysPath)

If shell.Run("cmd /c where node >nul 2>nul", 0, True) <> 0 Then
  MsgBox "Node.js was not found on this PC, so the Customer Copy window cannot start." & vbCrLf & vbCrLf & _
         "Install Node.js 22 or newer from nodejs.org, then open the shortcut again.", vbExclamation, TITLE
  WScript.Quit 1
End If

shell.CurrentDirectory = root
' Waits while the server runs (it stops by itself two minutes after the window closes).
code = shell.Run("node """ & appDir & "\server.mjs"" --open", 0, True)
If code <> 0 Then
  MsgBox "The Customer Copy program stopped with an error." & vbCrLf & vbCrLf & _
         "Details are in:" & vbCrLf & logFile, vbExclamation, TITLE
End If
