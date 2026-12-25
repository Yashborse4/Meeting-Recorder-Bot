; Inno Setup 6 Script for MeetRecord Pro Windows Installer
; Compile with: iscc installer\MeetRecorderSetup.iss
; (Install Inno Setup via: winget install JRSoftware.InnoSetup)

#define MyAppName "MeetRecord Pro"
#define MyAppVersion "1.2.6"
#define MyAppPublisher "MeetRecord Pro"
#define MyAppExeName "MeetRecordPro.exe"

[Setup]
AppId={{8F5E3B2A-7C41-4D9E-9A12-3B6F8E2C1D45}
AppName={#MyAppName}
AppVerName={#MyAppName} {#MyAppVersion}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={autopf}\{#MyAppName}
DefaultGroupName={#MyAppName}
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=admin
Uninstallable=yes
CreateUninstallRegKey=yes
UninstallDisplayName={#MyAppName}
UninstallDisplayIcon={app}\{#MyAppExeName}
VersionInfoVersion={#MyAppVersion}.0
VersionInfoProductName={#MyAppName}
VersionInfoCompany={#MyAppPublisher}
UsePreviousAppDir=yes
UsePreviousTasks=yes
CloseApplications=force
CloseApplicationsFilter=MeetRecordPro.exe,Google Meet Recorder.exe
RestartApplications=no
OutputDir=..\release
OutputBaseFilename=MeetRecordPro-Setup-v{#MyAppVersion}
SetupIconFile=..\app.ico
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
DisableProgramGroupPage=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked
Name: "startup"; Description: "Start {#MyAppName} silently when Windows starts"; GroupDescription: "Startup:"

[Files]
Source: "..\{#MyAppExeName}"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\app.ico"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\tray.ico"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\scripts\*"; DestDir: "{app}\scripts"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\Record Bot\dist\*"; DestDir: "{app}\Record Bot\dist"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\Record Bot\backend\public\*"; DestDir: "{app}\Record Bot\backend\public"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\Record Bot\backend\src\*"; DestDir: "{app}\Record Bot\backend\src"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\Record Bot\backend\package.json"; DestDir: "{app}\Record Bot\backend"; Flags: ignoreversion
Source: "..\Record Bot\backend\package-lock.json"; DestDir: "{app}\Record Bot\backend"; Flags: ignoreversion
Source: "..\Record Bot\backend\ffmpeg\*"; DestDir: "{app}\Record Bot\backend\ffmpeg"; Flags: ignoreversion recursesubdirs createallsubdirs skipifsourcedoesntexist
Source: "..\Record Bot\manifest.json"; DestDir: "{app}\Record Bot"; Flags: ignoreversion
Source: "..\Record Bot\package.json"; DestDir: "{app}\Record Bot"; Flags: ignoreversion

[InstallDelete]
; Clean up legacy executable and old Startup folder entries when upgrading in place
Type: files; Name: "{app}\Google Meet Recorder.exe"
Type: files; Name: "{app}\Record Bot\Google Meet Recorder.exe"
Type: files; Name: "{userstartup}\GoogleMeetRecorder.vbs"
Type: files; Name: "{userstartup}\Google Meet Recorder.lnk"
Type: files; Name: "{userstartup}\MeetRecord Pro.lnk"

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; IconFilename: "{app}\app.ico"
Name: "{group}\Uninstall {#MyAppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; IconFilename: "{app}\app.ico"; Tasks: desktopicon

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "MeetRecordPro"; ValueData: """{app}\{#MyAppExeName}"" --startup"; Flags: uninsdeletevalue; Tasks: startup

[Run]
Filename: "cmd.exe"; Parameters: "/c cd /d ""{app}\Record Bot\backend"" && npm install --omit=dev"; StatusMsg: "Installing Node.js dependencies..."; Flags: runhidden waituntilterminated
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchProgram,{#StringChange(MyAppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent

[UninstallRun]
Filename: "taskkill.exe"; Parameters: "/F /IM ""{#MyAppExeName}"""; Flags: runhidden; RunOnceId: "KillApp"

[Code]
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode: Integer;
begin
  Exec('curl.exe', '-s -m 2 -X POST http://127.0.0.1:3000/api/system/shutdown', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Exec('taskkill.exe', '/F /IM "MeetRecordPro.exe"', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Exec('taskkill.exe', '/F /IM "Google Meet Recorder.exe"', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Sleep(800);
  Result := '';
end;
