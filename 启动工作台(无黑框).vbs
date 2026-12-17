Option Explicit

Dim fso, shell, repoDir, playwrightDir, nodeCheck, cmdLine, logPath, envProc
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

repoDir = fso.GetParentFolderName(WScript.ScriptFullName)
playwrightDir = fso.BuildPath(repoDir, "node_modules\playwright")
logPath = fso.BuildPath(repoDir, "workbench-data\workbench.log")

nodeCheck = shell.Run("cmd.exe /c where node >nul 2>nul", 0, True)
If nodeCheck <> 0 Then
  MsgBox "Node.js not found in PATH. Please install Node.js 18+ first.", 16, "Dynamic Workbench"
  WScript.Quit 1
End If

If Not fso.FolderExists(playwrightDir) Then
  MsgBox "Missing node_modules\playwright in:" & vbCrLf & repoDir & vbCrLf & vbCrLf & "Please run `npm install` once before launching.", 48, "Dynamic Workbench"
  WScript.Quit 1
End If

shell.CurrentDirectory = repoDir
cmdLine = "node.exe workbench\server.js --open --log-file " & Chr(34) & logPath & Chr(34)
shell.Run cmdLine, 0, False
