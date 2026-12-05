; Pilot Binder installer (Inno Setup 6). Built by .github/workflows/release.yml (and windows-installer.yml in CI):
;   iscc /DAppVersion=1.4.0 /DPayload=..\..\..\release\pilot-binder-1.4.0-win-x64 /DOutDir=..\..\..\release pilot-binder.iss
;
; One file IT runs on the server: everything is inside (Node.js runtime, service wrapper, libraries, text-reading
; data); nothing is downloaded. It unpacks the program and hands over to setup-service.ps1, which does the real
; work (and which install.ps1 also uses for scripted installs). Run the same installer again, or a newer one, to
; upgrade: settings and data are kept, a backup is taken first, and a failed upgrade is rolled back.
;
; Silent install (for scripted deployments):  PilotBinder-Setup-1.4.0.exe /VERYSILENT /SUPPRESSMSGBOXES /DIR=D:\PilotBinder /PORT=8443 /CODEFILE=C:\secure\code.txt
; Silent uninstall, keeping data:              "D:\PilotBinder\unins000.exe" /VERYSILENT   (add /DELETEDATA to remove settings, data and local backups too)

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef Payload
  #error Define Payload: the unpacked release folder (pilot-binder-<version>-win-x64).
#endif
; Windows file versions are numbers only, so 1.4.0-rc.1 is stamped 1.4.0 (the full version is still AppVersion).
#if Pos("-", AppVersion) > 0
  #define NumericVersion Copy(AppVersion, 1, Pos("-", AppVersion) - 1)
#else
  #define NumericVersion AppVersion
#endif
#ifndef OutDir
  #define OutDir "."
#endif

[Setup]
AppId={{8C2E7A51-3F4B-4E6A-9D7E-5B1F0C2A9E47}
AppName=Pilot Binder
AppVersion={#AppVersion}
AppVerName=Pilot Binder {#AppVersion}
AppPublisher=Missinippi Airways
AppComments=Pilot records, training and expiry tracking
DefaultDirName={code:DefaultRoot}
UsePreviousAppDir=yes
DisableProgramGroupPage=yes
DefaultGroupName=Pilot Binder
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
WizardStyle=modern
SetupIconFile=..\..\..\web\public\favicon.ico
UninstallDisplayIcon={app}\app\deploy\windows\installer\pilot-binder.ico
UninstallDisplayName=Pilot Binder
OutputDir={#OutDir}
OutputBaseFilename=PilotBinder-Setup-{#AppVersion}
Compression=lzma2/max
SolidCompression=yes
CloseApplications=no
RestartApplications=no
SetupLogging=yes
DirExistsWarning=no
AllowNoIcons=yes
VersionInfoVersion={#NumericVersion}
VersionInfoProductName=Pilot Binder

[Messages]
WelcomeLabel2=This installs Pilot Binder [ver] on this server as a Windows service.%n%nEverything it needs is inside this installer: nothing is downloaded.%n%nIf Pilot Binder is already installed, this upgrades it. Settings and data are kept, and a backup is taken first.
SelectDirDesc=Where should Pilot Binder keep its program, settings and data?
SelectDirLabel3=The folder will hold app (the program), config (settings and the master key), data (the database and documents) and backups. A data disk such as D: is best. Use BitLocker on it: it holds personal information.

[Files]
; The program goes to app.incoming; setup-service.ps1 swaps it in (keeping the old one for rollback).
Source: "{#Payload}\*"; DestDir: "{app}\app.incoming"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "pilot-binder.ico"; DestDir: "{app}\app.incoming\deploy\windows\installer"; Flags: ignoreversion

[Icons]
Name: "{autoprograms}\Pilot Binder\Pilot Binder setup"; Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""{app}\app\deploy\windows\setup-link.ps1"""; IconFilename: "{app}\app\deploy\windows\installer\pilot-binder.ico"; Comment: "Open the setup wizard (new setup code, or change settings)"
Name: "{autoprograms}\Pilot Binder\Pilot Binder"; Filename: "https://localhost:{code:ThePort}/"; IconFilename: "{app}\app\deploy\windows\installer\pilot-binder.ico"
Name: "{autoprograms}\Pilot Binder\Pilot Binder logs"; Filename: "{app}\data\logs"
Name: "{autoprograms}\Pilot Binder\Install guide"; Filename: "{app}\app\docs\INSTALL.md"

[Run]
Filename: "{code:SetupUrl}"; Description: "Open the setup page now"; Flags: postinstall shellexec nowait skipifsilent; Check: HasSetupCode

[Code]
var
  PortPage: TInputQueryWizardPage;
  SetupCode, ResultMessage, ResultStatus, InstalledPort: String;
  DeleteData, Failed: Boolean;

function GetDriveType(lpRootPathName: String): Integer; external 'GetDriveTypeW@kernel32.dll stdcall';

// D:\PilotBinder on a server with a fixed D: drive (a data disk), otherwise on the system drive.
function DefaultRoot(Param: String): String;
begin
  if DirExists('D:\') and (GetDriveType('D:\') = 3) then Result := 'D:\PilotBinder' else Result := ExpandConstant('{sd}\PilotBinder');
end;

function CmdLineHas(const Name: String): Boolean;
var i: Integer;
begin
  Result := False;
  for i := 1 to ParamCount do
    if (CompareText(ParamStr(i), Name) = 0) or (Pos(Uppercase(Name) + '=', Uppercase(ParamStr(i))) = 1) then Result := True;
end;

function IsUpgrade(): Boolean;
begin
  Result := FileExists(ExpandConstant('{app}\app\server\dist\index.js'));
end;

procedure InitializeWizard();
begin
  PortPage := CreateInputQueryPage(wpSelectDir, 'Network port', 'Which port should Pilot Binder use for HTTPS?',
    'People and Microsoft''s application proxy connector reach Pilot Binder on this port. Keep 8443 unless IT uses it for something else.');
  PortPage.Add('Port:', False);
  PortPage.Values[0] := ExpandConstant('{param:PORT|8443}');
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := (PageID = PortPage.ID) and IsUpgrade();
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var p: Integer;
begin
  Result := True;
  if CurPageID = PortPage.ID then begin
    p := StrToIntDef(PortPage.Values[0], 0);
    if (p < 1) or (p > 65535) then begin
      MsgBox('Type a port number between 1 and 65535.', mbError, MB_OK);
      Result := False;
    end;
  end;
end;

function ThePort(Param: String): String;
var Lines: TArrayOfString; i: Integer;
begin
  Result := '';
  if InstalledPort <> '' then Result := InstalledPort
  else if LoadStringsFromFile(ExpandConstant('{app}\config\pilot-binder.env'), Lines) then
    for i := 0 to GetArrayLength(Lines) - 1 do
      if Pos('PB_PORT=', Lines[i]) = 1 then Result := Copy(Lines[i], 9, MaxInt);
  if Result = '' then Result := PortPage.Values[0];
end;

function HasSetupCode(): Boolean;
begin
  Result := SetupCode <> '';
end;

function SetupUrl(Param: String): String;
begin
  Result := 'https://localhost:' + ThePort('') + '/setup#code=' + SetupCode;
end;

function ReadResult(const FileName, Key: String): String;
var Lines: TArrayOfString; i: Integer;
begin
  Result := '';
  if LoadStringsFromFile(FileName, Lines) then
    for i := 0 to GetArrayLength(Lines) - 1 do
      if Pos(Key + '=', Lines[i]) = 1 then Result := Copy(Lines[i], Length(Key) + 2, MaxInt);
end;

procedure CurStepChanged(CurStep: TSetupStep);
var ResultFile, Params, CodeFile: String; Code: Integer;
begin
  if CurStep = ssPostInstall then begin
    WizardForm.StatusLabel.Caption := 'Setting up the Pilot Binder service (backup, start and check)...';
    ResultFile := ExpandConstant('{tmp}\result.txt');
    CodeFile := ExpandConstant('{param:CODEFILE|}');
    Params := '-NoProfile -ExecutionPolicy Bypass -File "' + ExpandConstant('{app}\app.incoming\deploy\windows\setup-service.ps1') + '"' +
      ' -Root "' + ExpandConstant('{app}') + '" -Port ' + PortPage.Values[0] + ' -ResultFile "' + ResultFile + '"';
    if CodeFile <> '' then Params := Params + ' -CodeFile "' + CodeFile + '"';
    if not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), Params, '', SW_HIDE, ewWaitUntilTerminated, Code) then Code := -1;
    SetupCode := ReadResult(ResultFile, 'SETUP_CODE');
    ResultMessage := ReadResult(ResultFile, 'MESSAGE');
    ResultStatus := ReadResult(ResultFile, 'STATUS');
    InstalledPort := ReadResult(ResultFile, 'PORT');
    Log('setup-service.ps1 exit ' + IntToStr(Code) + ': ' + ResultStatus + ': ' + ResultMessage);
    if (Code <> 0) then begin
      Failed := True;
      if ResultMessage = '' then ResultMessage := 'The service setup did not finish.';
      ResultMessage := ResultMessage + #13#10#13#10 + 'Details: ' + ExpandConstant('{app}\install.log');
      SuppressibleMsgBox(ResultMessage, mbError, MB_OK, IDOK);
    end;
  end;
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  if CurPageID = wpFinished then begin
    if Failed then
      WizardForm.FinishedLabel.Caption := ResultMessage
    else if SetupCode <> '' then
      WizardForm.FinishedLabel.Caption := 'Pilot Binder is installed and running.' + #13#10#13#10 +
        'Finish the setup in a browser. Your one-time setup code is:' + #13#10#13#10 + '        ' + SetupCode + #13#10#13#10 +
        'From another computer, open https://' + GetComputerNameString + ':' + ThePort('') + '/setup and type the code. ' +
        'The browser warns about the certificate until the company''s certificate is installed in the setup; that is expected.' + #13#10#13#10 +
        'Lost the code? Start menu > Pilot Binder > Pilot Binder setup makes a new one.'
    else
      WizardForm.FinishedLabel.Caption := ResultMessage + #13#10#13#10 + 'Admins can check everything under Server health in the app.';
  end;
end;

// Silent installs report a failed service setup through the exit code (1 failed, 2 upgrade rolled back).
function GetCustomSetupExitCode(): Integer;
begin
  Result := 0;
  if Failed then begin
    if ResultStatus = 'rolledback' then Result := 2 else Result := 1;
  end;
end;

function InitializeUninstall(): Boolean;
begin
  DeleteData := CmdLineHas('/DELETEDATA');
  if not UninstallSilent() then
    DeleteData := MsgBox('Also delete Pilot Binder''s settings, master key, database, documents and local backups?' + #13#10#13#10 +
      'Choose No (recommended) to keep them: they are the company''s records, and reinstalling in the same folder picks them up again.',
      mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES;
  Result := True;
end;

// Stops and removes the service and the program before Inno removes its own files; data only if asked.
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var Params: String; Code: Integer;
begin
  if CurUninstallStep = usUninstall then begin
    Params := '-NoProfile -ExecutionPolicy Bypass -File "' + ExpandConstant('{app}\app\deploy\windows\uninstall-service.ps1') + '" -Root "' + ExpandConstant('{app}') + '"';
    if DeleteData then Params := Params + ' -DeleteData';
    Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), Params, '', SW_HIDE, ewWaitUntilTerminated, Code);
    Log('uninstall-service.ps1 exit ' + IntToStr(Code));
  end;
end;
