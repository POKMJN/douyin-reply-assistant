#define MyAppName "抖音回复助手"
#ifndef MyAppVersion
#define MyAppVersion "1.3.3"
#endif
#ifndef MyAppVersionInfo
#define MyAppVersionInfo "1.3.3.0"
#endif
#define MyAppPublisher "抖音回复助手"
#define MyAppExeName "抖音回复助手.exe"
#ifndef StageDir
#define StageDir "installer-stage"
#endif
#ifndef OutputDir
#define OutputDir "dist-installer"
#endif

[Setup]
AppId={{D764D0BC-CF29-4EBD-B669-C53060B4FA93}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppSupportURL=https://github.com/POKMJN/douyin-reply-assistant
AppUpdatesURL=https://github.com/POKMJN/douyin-reply-assistant/releases
VersionInfoVersion={#MyAppVersionInfo}
VersionInfoProductName={#MyAppName}
VersionInfoProductVersion={#MyAppVersionInfo}
VersionInfoDescription={#MyAppName} 安装程序
DefaultDirName={localappdata}\Programs\{#MyAppName}
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
AllowNoIcons=yes
OutputDir={#OutputDir}
OutputBaseFilename=DouyinReplyAssistant-Setup-v{#MyAppVersion}
Compression=lzma2/max
SolidCompression=yes
LZMAUseSeparateProcess=yes
WizardStyle=modern
SetupIconFile={#StageDir}\app.ico
UninstallDisplayName={#MyAppName}
UninstallDisplayIcon={app}\{#MyAppExeName}
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
CloseApplications=yes
RestartApplications=no
ChangesAssociations=no
ChangesEnvironment=no
CreateUninstallRegKey=yes

[Languages]
Name: "chinesesimplified"; MessagesFile: "{#StageDir}\ChineseSimplified.isl"

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "附加图标:"

[Files]
; Electron 主程序与运行时
Source: "{#StageDir}\{#MyAppExeName}"; DestDir: "{app}"; Flags: ignoreversion uninsremovereadonly
Source: "{#StageDir}\d3dcompiler_47.dll"; DestDir: "{app}"; Flags: ignoreversion uninsremovereadonly
Source: "{#StageDir}\ffmpeg.dll"; DestDir: "{app}"; Flags: ignoreversion uninsremovereadonly
Source: "{#StageDir}\libEGL.dll"; DestDir: "{app}"; Flags: ignoreversion uninsremovereadonly
Source: "{#StageDir}\libGLESv2.dll"; DestDir: "{app}"; Flags: ignoreversion uninsremovereadonly
Source: "{#StageDir}\vk_swiftshader.dll"; DestDir: "{app}"; Flags: ignoreversion uninsremovereadonly
Source: "{#StageDir}\vulkan-1.dll"; DestDir: "{app}"; Flags: ignoreversion uninsremovereadonly
Source: "{#StageDir}\icudtl.dat"; DestDir: "{app}"; Flags: ignoreversion uninsremovereadonly
Source: "{#StageDir}\snapshot_blob.bin"; DestDir: "{app}"; Flags: ignoreversion uninsremovereadonly
Source: "{#StageDir}\v8_context_snapshot.bin"; DestDir: "{app}"; Flags: ignoreversion uninsremovereadonly
Source: "{#StageDir}\chrome_100_percent.pak"; DestDir: "{app}"; Flags: ignoreversion uninsremovereadonly
Source: "{#StageDir}\chrome_200_percent.pak"; DestDir: "{app}"; Flags: ignoreversion uninsremovereadonly
Source: "{#StageDir}\resources.pak"; DestDir: "{app}"; Flags: ignoreversion uninsremovereadonly
Source: "{#StageDir}\vk_swiftshader_icd.json"; DestDir: "{app}"; Flags: ignoreversion uninsremovereadonly
Source: "{#StageDir}\locales\zh-CN.pak"; DestDir: "{app}\locales"; Flags: ignoreversion uninsremovereadonly
Source: "{#StageDir}\locales\en-US.pak"; DestDir: "{app}\locales"; Flags: ignoreversion uninsremovereadonly

; 应用包与必须解包的原生/模型组件（ASR、ffmpeg 等）
Source: "{#StageDir}\resources\app.asar"; DestDir: "{app}\resources"; Flags: ignoreversion uninsremovereadonly
Source: "{#StageDir}\resources\app.asar.unpacked\*"; DestDir: "{app}\resources\app.asar.unpacked"; Flags: ignoreversion recursesubdirs createallsubdirs uninsremovereadonly

; 许可证和说明
Source: "{#StageDir}\LICENSE.electron.txt"; DestDir: "{app}"; Flags: ignoreversion uninsremovereadonly
Source: "{#StageDir}\LICENSES.chromium.html"; DestDir: "{app}"; Flags: ignoreversion uninsremovereadonly
Source: "{#StageDir}\使用说明.txt"; DestDir: "{app}"; Flags: ignoreversion uninsremovereadonly

[Icons]
Name: "{autoprograms}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "启动 {#MyAppName}"; Flags: nowait postinstall skipifsilent
