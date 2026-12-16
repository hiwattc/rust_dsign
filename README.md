# dsign — 문서 서명

메일로 받은 IT 정기점검 문서(Word·Excel·PowerPoint·HTML·PDF)를 열어 **서명 이미지·날짜·체크·글자**를 놓고 **PDF로 저장**하는 Windows/macOS 앱.

## 실행 화면
![dsign 실행 화면 — 점검 보고서에 서명·날짜·체크·의견을 놓은 상태](docs/images/screenshot.png)

왼쪽에서 서명·날짜·체크·텍스트를 골라 문서에 놓고, 오른쪽 위 `PDF로 저장`을 누르면 아래처럼 저장됩니다(원본 내용은 벡터 그대로, 놓은 항목만 이미지로 얹힘).

<p align="center"><img src="docs/images/result-pdf.png" alt="저장된 PDF" width="520"></p>

> 화면의 문서·서명·이름은 예시입니다.

## 쓰는 법
1. 왼쪽 **내 서명**에서 서명 PNG를 등록(흰 배경 자동 제거·여백 자르기)하거나 **그리기**로 직접 서명. 한 번만 하면 됩니다.
2. 문서를 창에 **끌어 놓거나** `열기`(Ctrl+O). Word/Excel/PowerPoint는 설치된 MS Office(없으면 LibreOffice)로 PDF로 바꿔 보여 줍니다.
3. 서명·오늘 날짜·체크·텍스트를 클릭(보고 있는 페이지 가운데) 또는 끌어서 놓고, 모서리로 크기 조절. 방향키 미세 이동, Delete, Ctrl+Z.
4. 내용을 고쳐야 하면 `원본 수정` → Word/Excel에서 고치고 저장 → `다시 불러오기` (놓은 서명은 그대로).
5. `PDF로 저장`(Ctrl+S) → 기본 이름 `원본이름_서명.pdf`, 원본과 같은 폴더. 저장 후 `폴더에서 보기`로 메일에 첨부.

**매달 같은 양식**이면 `서명 위치` → `현재 위치 저장`. 다음 달 비슷한 이름의 파일(숫자·날짜만 다른)을 열면 그 위치를 제안하고, 날짜는 오늘로 바뀝니다.

## 변환 프로그램
| 문서 / OS | 순서(자동) | 비고 |
|---|---|---|
| Windows | MS Office → LibreOffice | 앱이 Office를 COM으로 직접 호출(PowerShell 불필요, 보안 정책에 막히지 않음)해 `ExportAsFixedFormat`. 이미 열어 둔 Office 창은 건드리지 않음 |
| macOS | LibreOffice → MS Office | Office for Mac은 처음에 파일 접근 허용 창이 뜰 수 있음 |
| HTML (`.html` `.htm` `.mht`) | Edge/Chrome → (위 순서) | 브라우저를 창 없이 실행해 A4로 인쇄. 같은 폴더의 이미지·CSS도 반영 |

설정에서 Office/LibreOffice 중 하나만 쓰도록 고를 수 있습니다. PDF 파일은 변환 없이 바로 열립니다. 한글(HWP)은 아직 지원하지 않습니다(한글에서 PDF로 저장 후 열기).

## 시스템 구성도
메일로 받은 문서를 사용자 PC 안에서만 처리합니다. 서버·외부 네트워크를 쓰지 않으므로 폐쇄망에서 그대로 동작합니다.

```mermaid
flowchart LR
    mail["메일 클라이언트<br/>(점검 문서 첨부)"]
    subgraph PC["사용자 PC (Windows / macOS) — 외부 통신 없음"]
        direction LR
        src["원본 문서<br/>docx · xlsx · pptx · html · pdf"]
        subgraph app["dsign"]
            ui["화면 (WebView)<br/>pdf.js 보기 · 서명 놓기"]
            core["Rust 코어<br/>변환 · PDF 합성 · 저장소"]
            ui <-- "Tauri IPC" --> core
        end
        subgraph conv["설치된 변환 프로그램 (자동 선택)"]
            office["MS Office<br/>Win: COM · Mac: AppleScript"]
            lo["LibreOffice<br/>soffice --headless"]
            br["Edge / Chrome<br/>headless 인쇄 (HTML)"]
        end
        data[("앱 데이터<br/>서명 PNG · 서명 위치 · 설정")]
        cache[("변환 캐시<br/>7일 보관")]
        out["결과 PDF<br/>원본이름_서명.pdf"]
    end
    mail -- "첨부 저장" --> src
    src -- "열기 / 끌어 놓기" --> core
    core -- "PDF로 변환 요청" --> conv
    conv -- "PDF" --> cache
    core <--> data
    core -- "서명 합성 후 저장" --> out
    out -- "회신 첨부" --> mail
```

## 아키텍처
```mermaid
flowchart TB
    subgraph FE["프론트엔드 — Vite · TypeScript (src/)"]
        main["main.ts<br/>열기 · 다시 불러오기 · 내보내기 · 단축키"]
        viewer["viewer.ts<br/>pdf.js 렌더 · 확대 · 좌표 변환"]
        overlays["overlays.ts<br/>놓기 · 이동 · 크기"]
        raster["raster.ts<br/>텍스트 · 날짜 · 체크 → PNG"]
        side["sidebar.ts · dialogs.ts<br/>서명 목록 · 속성 · 그리기"]
        presets["presets.ts<br/>서명 위치 저장 · 제안"]
        ipc["ipc.ts<br/>명령 래퍼"]
    end
    subgraph BE["백엔드 — Rust · Tauri v2 (src-tauri/src/)"]
        cmd["commands.rs<br/>IPC 명령"]
        convert["convert.rs<br/>문서 → PDF · 캐시"]
        stamp["stamp.rs<br/>lopdf로 이미지 합성"]
        sigs["signatures.rs<br/>배경 제거 · 여백 자르기"]
        err["error.rs<br/>AppError(사용자 메시지 / 상세)"]
    end
    main --> viewer & overlays & side & presets
    overlays --> raster
    main & side & presets --> ipc
    ipc -- "invoke" --> cmd
    cmd --> convert & stamp & sigs
    cmd -.-> err
```

**문서를 열고 저장하기까지**
```mermaid
sequenceDiagram
    actor U as 사용자
    participant F as 프론트엔드
    participant R as Rust 코어
    participant C as Office / LibreOffice / 브라우저
    U->>F: 문서 열기 (끌어 놓기 · Ctrl+O)
    F->>R: open_document(path)
    alt PDF가 아니고 캐시에 없음
        R->>C: 작업 폴더 복사본을 PDF로 변환
        C-->>R: PDF
    end
    R-->>F: PDF 경로
    F->>R: read_pdf
    R-->>F: PDF 바이트 → pdf.js로 표시
    U->>F: 서명 · 날짜 · 체크 놓기
    U->>F: PDF로 저장 (Ctrl+S)
    F->>F: 화면 좌표 → PDF 행렬(cm) 계산<br/>(convertToPdfPoint, /Rotate 반영)<br/>텍스트 · 체크는 PNG로
    F->>R: export_pdf(이미지, 위치 행렬)
    R->>R: 원본 페이지 내용은 q…Q로 보존<br/>이미지 XObject(+투명 마스크) 추가
    R-->>F: 저장 경로 → 폴더에서 보기
```

| 설계 포인트 | 내용 |
|---|---|
| 원본 보호 | 원본은 작업 폴더로 복사한 뒤 변환. 잠그거나 고치지 않음. 이미 열린 Office 창은 닫지 않음 |
| 보이는 그대로 저장 | 텍스트·날짜·체크를 화면과 같은 PNG로 만들어 넣음 → 한글 글꼴 포함 불필요, 화면과 결과가 같음 |
| 정확한 위치 | 위치 행렬을 pdf.js viewport로 계산 → 회전된 페이지(/Rotate)와 원점이 0이 아닌 페이지도 정확 |
| 원본 품질 유지 | 페이지를 다시 그리지 않고 기존 내용 위에 이미지만 얹음 → 글자·도형이 벡터 그대로 |
| 폐쇄망 | CDN 없음. pdf.js 글꼴·cmap·wasm과 Noto Sans KR을 앱에 포함 |

## 빌드
```bash
npm install
npx tauri dev                       # 개발 실행
npx tauri build --bundles app       # macOS
# Windows (macOS에서 크로스 빌드)
cargo install cargo-xwin --locked && rustup target add x86_64-pc-windows-msvc
npx tauri build --runner cargo-xwin --target x86_64-pc-windows-msvc --bundles nsis
# → src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/dsign_*_x64-setup.exe
```

## 데이터 위치
서명·설정·서명 위치: Windows `%APPDATA%\com.dsign.app`, macOS `~/Library/Application Support/com.dsign.app`
(`signatures/`, `settings.json`, `presets.json`, `recent.json`). 변환 캐시는 OS 캐시 폴더, 7일 지나면 지움.

로그: Windows `%LOCALAPPDATA%\com.dsign.app\logs\dsign.log`, macOS `~/Library/Logs/com.dsign.app/dsign.log`.
오류 알림의 `자세히` 버튼으로 Office가 돌려준 오류 코드·설명을 보고 복사할 수 있습니다.
