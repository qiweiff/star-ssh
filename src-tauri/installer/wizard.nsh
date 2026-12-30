; This file is included by Tauri before it declares the NSIS pages.
; Keep Tauri's installation, upgrade and shortcut callbacks intact.
SetFont /LANG=1033 "Segoe UI" 9
SetFont /LANG=2052 "Microsoft YaHei UI" 9
Caption "StarSSH"
UninstallCaption "StarSSH"
!define MUI_TEXTCOLOR "142649"
!define MUI_HEADERIMAGE_RIGHT
!define MUI_WELCOMEPAGE_TITLE "$(StarWelcome)"
!define MUI_WELCOMEPAGE_TEXT "$(StarIntro)"
!define MUI_PAGE_CUSTOMFUNCTION_SHOW StarWelcomeShow
!define MUI_PAGE_HEADER_TEXT "$(StarLocation)"
!define MUI_PAGE_HEADER_SUBTEXT "$(StarScope)"
!define MUI_DIRECTORYPAGE_TEXT_TOP "$(StarFolder)"

; Keep the original controls and use the same dialog units as Modern UI.
!macro StarLayout control y height
  System::Call '*(i 125, i ${y}, i 182, i ${height})p.r0'
  System::Call 'user32::MapDialogRect(p $HWNDPARENT, p r0)'
  System::Call '*$0(i.r1, i.r2, i.r3, i.r4)'
  System::Free $0
  System::Call 'user32::MoveWindow(p ${control}, i r1, i r2, i r3, i r4, i 1)'
!macroend

!macro StarHeading title body
  Call StarPage
  !insertmacro StarLayout ${title} 42 25
  !insertmacro StarLayout ${body} 68 40
  SendMessage ${title} ${WM_SETFONT} $StarTitleFont 0
  SetCtlColors ${body} "455B76" "${MUI_BGCOLOR}"
!macroend

; VERSION and ARCH are available here, after Tauri has read the bundle config.
!macro NSIS_HOOK_PREFINISHPAGE
  BrandingText "StarSSH  v${VERSION}"
  ; Continue straight to the launch options on success.
  !undef /noerrors MUI_FINISHPAGE_NOAUTOCLOSE

  LangString StarWelcome 2052 "欢迎安装 StarSSH"
  LangString StarWelcome 1033 "Install StarSSH"
  LangString StarIntro 2052 "在同一窗口使用 SSH 终端、传输文件，$\r$\n随时查看服务器的运行状态。"
  LangString StarIntro 1033 "Connect to your servers, transfer files and monitor system resources in one SSH workspace."
  LangString StarBefore 2052 "安装前"
  LangString StarBefore 1033 "Before you start"
  LangString StarClose 2052 "如果 StarSSH 正在运行，请先保存工作并退出。"
  LangString StarClose 1033 "If StarSSH is running, save your work and close the app before continuing."
  LangString StarLocation 2052 "选择安装位置"
  LangString StarLocation 1033 "Choose an install location"
  LangString StarScope 2052 "仅为当前 Windows 用户安装 StarSSH。"
  LangString StarScope 1033 "Install StarSSH for the current Windows user."
  LangString StarFolder 2052 "使用默认目录，或点击「浏览」选择其他文件夹。$\r$\n$\r$\n如果电脑上缺少 WebView2 运行时，安装程序会联网下载并安装。"
  LangString StarFolder 1033 "Use the default folder or click Browse to choose a different location.$\r$\n$\r$\nIf WebView2 Runtime is missing, setup will download and install it."
  LangString StarReady 2052 "StarSSH 已安装"
  LangString StarReady 1033 "StarSSH is ready"
  LangString StarStart 2052 "在「连接管理」中添加或打开 SSH 连接。"
  LangString StarStart 1033 "Use Connection Manager to add a server or open a saved connection."
  LangString StarRun 2052 "启动 StarSSH"
  LangString StarRun 1033 "Launch StarSSH"
  LangString StarShortcut 2052 "创建桌面快捷方式"
  LangString StarShortcut 1033 "Create a desktop shortcut"

  !define MUI_FINISHPAGE_TITLE "$(StarReady)"
  !define MUI_FINISHPAGE_TEXT "$(StarStart)"
  !define MUI_FINISHPAGE_RUN_TEXT "$(StarRun)"
  !define /redef MUI_FINISHPAGE_SHOWREADME_TEXT "$(StarShortcut)"
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW StarFinishShow

  ; Declare MUI's finish control handles before referencing them below.
  !insertmacro MUI_FINISHPAGE_INTERFACE
  Var StarTitleFont
  Var StarLabelFont

  Function StarPage
    ${If} $StarTitleFont == ""
      CreateFont $StarTitleFont "$(^Font)" 16 700
      CreateFont $StarLabelFont "$(^Font)" 9 600
    ${EndIf}
    ${NSD_CreateLabel} 125u 21u 182u 14u "v${VERSION}    ·    Windows ${ARCH}"
    Pop $0
    SetCtlColors $0 "1362BD" "${MUI_BGCOLOR}"
    SendMessage $0 ${WM_SETFONT} $StarLabelFont 0
  FunctionEnd

  Function StarWelcomeShow
    System::Store S
    !insertmacro StarHeading $mui.WelcomePage.Title $mui.WelcomePage.Text
    ${NSD_CreateLabel} 125u 119u 182u 13u "$(StarBefore)"
    Pop $0
    SetCtlColors $0 "${MUI_TEXTCOLOR}" "${MUI_BGCOLOR}"
    SendMessage $0 ${WM_SETFONT} $StarLabelFont 0
    ${NSD_CreateLabel} 125u 137u 182u 39u "$(StarClose)"
    Pop $0
    SetCtlColors $0 "455B76" "${MUI_BGCOLOR}"
    System::Store L
  FunctionEnd

  Function StarFinishShow
    IfRebootFlag done
    System::Store S
    !insertmacro StarHeading $mui.FinishPage.Title $mui.FinishPage.Text
    !insertmacro StarLayout $mui.FinishPage.Run 111 16
    !insertmacro StarLayout $mui.FinishPage.ShowReadme 132 16
    System::Store L
    done:
  FunctionEnd
!macroend
