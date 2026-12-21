Unicode true
RequestExecutionLevel user
Name "Lyapunov Windows x64 预览版"
OutFile "${OUTPUT}"
InstallDir "D:\Lyapunov-0.3.0-preview"
SetCompressor zlib
SetCompress off
CRCCheck force
!include "MUI2.nsh"
!include "x64.nsh"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Section
  ${IfNot} ${RunningX64}
    Abort "需要 Windows x64"
  ${EndIf}
  IfFileExists "$INSTDIR\." occupied
  SetOutPath "$INSTDIR"
  File /oname=runtime.tar.zst "${PAYLOAD}"
  nsExec::ExecToLog '"$SYSDIR\tar.exe" -xf runtime.tar.zst'
  Pop $0
  StrCmp $0 0 +2
    Abort "载荷解压失败，请检查系统 tar、磁盘空间和路径长度。"
  Delete "$INSTDIR\runtime.tar.zst"
  nsExec::ExecToLog '"$INSTDIR\runtime\node\node.exe" "distribution\windows\install.mjs"'
  Pop $0
  StrCmp $0 0 +2
    Abort "初始化失败，请检查文件系统是否支持目录联接及 VC++ x64 运行库。"
  CreateShortcut "$INSTDIR\Lyapunov.lnk" "$INSTDIR\runtime\electron\Lyapunov.exe"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  Goto done
  occupied:
  MessageBox MB_OK|MB_ICONSTOP "此目录已存在。请选择全新的安装目录。" /SD IDOK
  Abort
  done:
SectionEnd

Section "Uninstall"
  SetOutPath "$INSTDIR"
  nsExec::ExecToLog '"$INSTDIR\runtime\node\node.exe" "distribution\windows\uninstall.mjs"'
  Pop $0
  StrCmp $0 0 +2
    Abort "卸载未完成，请先退出工作台。"
  Delete "$INSTDIR\Lyapunov.lnk"
  Delete "$INSTDIR\runtime\node\node.exe"
  Delete "$INSTDIR\distribution\windows\uninstall.mjs"
  Delete "$INSTDIR\files.json"
  RMDir "$INSTDIR\runtime\node"
  RMDir "$INSTDIR\runtime"
  RMDir "$INSTDIR\distribution\windows"
  RMDir "$INSTDIR\distribution"
  Delete "$INSTDIR\Uninstall.exe"
  SetOutPath "$TEMP"
  RMDir "$INSTDIR"
SectionEnd
