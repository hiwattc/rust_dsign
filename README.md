# dsign — 문서 서명

메일로 받은 IT 정기점검 문서(Word·Excel·PowerPoint·HTML·PDF)를 열어 **서명 이미지·날짜·체크·글자**를 놓고 **PDF로 저장**하는 Windows/macOS 앱.

## 쓰는 법
1. 왼쪽 **내 서명**에서 서명 PNG를 등록(흰 배경 자동 제거·여백 자르기)하거나 **그리기**로 직접 서명. 한 번만 하면 됩니다.
2. 문서를 창에 **끌어 놓거나** `열기`(Ctrl+O). Word/Excel/PowerPoint는 설치된 MS Office(없으면 LibreOffice)로 PDF로 바꿔 보여 줍니다.
3. 서명·오늘 날짜·체크·텍스트를 클릭(보고 있는 페이지 가운데) 또는 끌어서 놓고, 모서리로 크기 조절. 방향키 미세 이동, Delete, Ctrl+Z.
4. 내용을 고쳐야 하면 `원본 수정` → Word/Excel에서 고치고 저장 → `다시 불러오기` (놓은 서명은 그대로).
5. `PDF로 저장`(Ctrl+S) → 기본 이름 `원본이름_서명.pdf`, 원본과 같은 폴더. 저장 후 `폴더에서 보기`로 메일에 첨부.

**매달 같은 양식**이면 `서명 위치` → `현재 위치 저장`. 다음 달 비슷한 이름의 파일(숫자·날짜만 다른)을 열면 그 위치를 제안하고, 날짜는 오늘로 바뀝니다.

## 변환 프로그램
| OS | 순서(자동) | 비고 |
|---|---|---|
| Windows | MS Office → LibreOffice | Office를 창 없이 실행해 `ExportAsFixedFormat`. 이미 열어 둔 Office 창은 건드리지 않음 |
| macOS | LibreOffice → MS Office | Office for Mac은 처음에 파일 접근 허용 창이 뜰 수 있음 |

| HTML (`.html` `.htm` `.mht`) | Edge/Chrome → (위 순서) | 브라우저를 창 없이 실행해 A4로 인쇄. 같은 폴더의 이미지·CSS도 반영 |

설정에서 Office/LibreOffice 중 하나만 쓰도록 고를 수 있습니다. PDF 파일은 변환 없이 바로 열립니다. 한글(HWP)은 아직 지원하지 않습니다(한글에서 PDF로 저장 후 열기).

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
