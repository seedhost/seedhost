; The Windows installer: double-click, wait for the bar, SeedHost opens. No wizard pages and no administrator prompt.
; Built by tools/package-installer.mjs, which passes AppVersion, SourceDir, OutputDir, OutputName and AppName.
;
; The in-app updater replaces everything in the app folder with the new build and refuses to run if it finds files that
; aren't SeedHost's. So nothing else may live in {app}: the uninstaller gets a folder of its own beside it, and the
; uninstaller removes the app by folder and pattern, because an update can add files this installer never knew about.
; Worlds and settings are in %APPDATA%\SeedHost (or where the user moved them) and are never touched here.

#ifndef AppName
  #define AppName "SeedHost"
#endif

[Setup]
#if AppName == "SeedHost"
AppId=SeedHost
#else
AppId={#AppName}
#endif
AppName={#AppName}
; No version in "Installed apps": the app updates itself, so a number written here would soon be wrong.
AppVerName={#AppName}
AppPublisher=SeedHost
AppPublisherURL=https://seedhost.org
AppSupportURL=https://github.com/seedhost/seedhost/issues
VersionInfoVersion={#AppVersion}
VersionInfoDescription=SeedHost installer
PrivilegesRequired=lowest
DefaultDirName={localappdata}\Programs\{#AppName}
UsePreviousAppDir=no
UninstallFilesDir={app} Uninstall
UninstallDisplayIcon={app}\SeedHost.exe
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
DisableWelcomePage=yes
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableReadyPage=yes
DisableFinishedPage=yes
; Never let Windows close a running SeedHost: it may be hosting a world. The code below asks the user to quit it.
CloseApplications=no
RestartApplications=no
SetupIconFile=..\..\apps\desktop\icon.ico
WizardSmallImageFile=..\..\apps\desktop\icon.png
WizardStyle=modern
Compression=lzma2/max
SolidCompression=yes
OutputDir={#OutputDir}
OutputBaseFilename={#OutputName}

[Messages]
SetupAppTitle=Install {#AppName}
SetupWindowTitle=Install {#AppName}
ConfirmUninstall=Remove %1 from this PC?%n%nYour worlds, backups and settings stay on this PC, so you can install it again later.
UninstalledAll=%1 was removed. Your worlds, backups and settings are still on this PC.

[InstallDelete]
; Files an older build left behind.
Type: filesandordirs; Name: "{app}\resources"
Type: filesandordirs; Name: "{app}\locales"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\SeedHost.exe"; WorkingDir: "{app}"; AppUserModelID: "com.seedhost.SeedHost"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\SeedHost.exe"; WorkingDir: "{app}"; AppUserModelID: "com.seedhost.SeedHost"

[Run]
Filename: "{app}\SeedHost.exe"; WorkingDir: "{app}"; Flags: nowait skipifsilent

[UninstallDelete]
Type: filesandordirs; Name: "{app}\resources"
Type: filesandordirs; Name: "{app}\locales"
Type: files; Name: "{app}\SeedHost.exe"
Type: files; Name: "{app}\LICENSE*"
Type: files; Name: "{app}\version"
Type: files; Name: "{app}\*.dll"
Type: files; Name: "{app}\*.pak"
Type: files; Name: "{app}\*.bin"
Type: files; Name: "{app}\icudtl.dat"
Type: files; Name: "{app}\vk_swiftshader_icd.json"
; Only if empty, so anything somebody put there themselves survives.
Type: dirifempty; Name: "{app}"

[Code]
const
  AskToQuit = 'SeedHost is open. Right-click its icon next to the clock, choose Quit safely, then click Retry.';

{ Windows refuses to open a program for writing while it runs. }
function InstalledCopyIsRunning: Boolean;
var
  Exe: String;
  Stream: TFileStream;
begin
  Result := False;
  Exe := ExpandConstant('{app}\SeedHost.exe');
  if not FileExists(Exe) then exit;
  try
    Stream := TFileStream.Create(Exe, fmOpenReadWrite or fmShareDenyNone);
    Stream.Free;
  except
    Result := True;
  end;
end;

{ A copy unzipped somewhere else: only one SeedHost runs at a time, so the new one would just show the old one. }
function AnyCopyIsRunning: Boolean;
var
  Locator, Service, Found: Variant;
begin
  Result := InstalledCopyIsRunning;
  if Result then exit;
  try
    Locator := CreateOleObject('WbemScripting.SWbemLocator');
    Service := Locator.ConnectServer('.', 'root\CIMV2');
    Found := Service.ExecQuery('SELECT ProcessId FROM Win32_Process WHERE Name = ''SeedHost.exe''');
    Result := Found.Count > 0;
  except
    Result := False;
  end;
end;

{ Inno Setup always stops on this page when it is the first one. The user already double-clicked, so go on. }
procedure CurPageChanged(CurPageID: Integer);
begin
  WizardForm.FilenameLabel.Visible := False;
  if (CurPageID = wpReady) and not WizardSilent then
    PostMessage(WizardForm.NextButton.Handle, $00F5 { BM_CLICK }, 0, 0);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Installed, Mine: Int64;
  InstalledText: String;
begin
  Result := '';
  if GetPackedVersion(ExpandConstant('{app}\SeedHost.exe'), Installed) and StrToVersion('{#AppVersion}', Mine)
    and (ComparePackedVersion(Installed, Mine) > 0) then begin
    GetVersionNumbersString(ExpandConstant('{app}\SeedHost.exe'), InstalledText);
    Result := 'This PC already has a newer SeedHost (' + InstalledText + '; this installer has {#AppVersion}). Open it from the Start menu.';
    exit;
  end;
  if WizardSilent then begin
    if InstalledCopyIsRunning then Result := AskToQuit;
    exit;
  end;
  while AnyCopyIsRunning do
    if MsgBox(AskToQuit, mbInformation, MB_RETRYCANCEL) <> IDRETRY then begin
      Result := 'SeedHost is still open, so nothing was changed. Quit it, then run this installer again.';
      exit;
    end;
end;

function InitializeUninstall: Boolean;
begin
  Result := True;
  while InstalledCopyIsRunning do
    if UninstallSilent or (MsgBox(AskToQuit, mbInformation, MB_RETRYCANCEL) <> IDRETRY) then begin
      Result := False;
      exit;
    end;
end;

{ The app itself registers "start with Windows" and seedhost:// links. Remove them only if they point at this copy. }
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Names: TArrayOfString;
  Value, Exe: String;
  I: Integer;
begin
  if CurUninstallStep <> usPostUninstall then exit;
  Exe := Lowercase(ExpandConstant('{app}\SeedHost.exe'));
  if RegGetValueNames(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run', Names) then
    for I := 0 to GetArrayLength(Names) - 1 do
      if RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run', Names[I], Value) and (Pos(Exe, Lowercase(Value)) > 0) then
        RegDeleteValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run', Names[I]);
  if RegQueryStringValue(HKCU, 'Software\Classes\seedhost\shell\open\command', '', Value) and (Pos(Exe, Lowercase(Value)) > 0) then
    RegDeleteKeyIncludingSubkeys(HKCU, 'Software\Classes\seedhost');
end;
