; 百家号发布助手 - Inno Setup 安装脚本
; 编译：ISCC.exe bjh-setup.iss

#define MyAppName "百家号发布助手"
#define MyAppVersion "1.2.0"
#define MyAppExeName "BjhPublishTool.exe"
#define StageDir "C:\Users\Administrator\Documents\deepseek-harness\default-workspace\bjh-tool\packaging\stage\BjhPublishTool"

[Setup]
AppId={{7E2B9C41-5A3D-4F88-9C21-6D4E0B7A8F13}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher=个人开发
DefaultDirName={autopf}\BjhPublishTool
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
OutputDir=C:\Users\Administrator\Desktop
OutputBaseFilename=百家号发布助手-安装程序-{#MyAppVersion}
SetupIconFile={#StageDir}\ui\icon.ico
UninstallDisplayIcon={app}\node_modules\electron\dist\{#MyAppExeName}
Compression=lzma2/fast
SolidCompression=yes
WizardStyle=modern
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0

[Languages]
Name: "chinesesimplified"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "附加任务："; Flags: checkedonce

[Files]
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\node_modules\electron\dist\{#MyAppExeName}"; Parameters: """{app}"" --no-sandbox"; WorkingDir: "{app}"; IconFilename: "{app}\ui\icon.ico"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\node_modules\electron\dist\{#MyAppExeName}"; Parameters: """{app}"" --no-sandbox"; WorkingDir: "{app}"; IconFilename: "{app}\ui\icon.ico"; Tasks: desktopicon

[Run]
Filename: "{app}\node_modules\electron\dist\{#MyAppExeName}"; Parameters: """{app}"" --no-sandbox"; WorkingDir: "{app}"; Description: "立即运行 {#MyAppName}"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
Type: filesandordirs; Name: "{app}\logs"
Type: filesandordirs; Name: "{app}\out"
Type: filesandordirs; Name: "{app}\runtime\tmp"

[Code]
// 卸载时询问是否连账号数据一起删（默认保留）
function InitializeUninstall(): Boolean;
var
  Answer: Integer;
begin
  Result := True;
  Answer := MsgBox('是否同时删除账号数据（账号本、登录态、发布记录）？' + #13#10 +
                   '选择"否"将保留，方便以后重装继续用。', mbConfirmation, MB_YESNO or MB_DEFBUTTON2);
  if Answer = IDYES then
  begin
    DelTree(ExpandConstant('{app}\data'), True, True, True);
    DelTree(ExpandConstant('{app}\profiles'), True, True, True);
    DelTree(ExpandConstant('{app}\inbox'), True, True, True);
    DelTree(ExpandConstant('{app}\runtime\cookies'), True, True, True);
    DelTree(ExpandConstant('{app}\runtime\electron-userdata'), True, True, True);
  end;
end;
