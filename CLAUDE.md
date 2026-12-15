# dsign

메일로 받은 Word·Excel·PowerPoint·PDF 문서에 서명 이미지를 놓고 PDF로 내보내는 데스크톱 앱.
Tauri v2 + Rust + Vite/TypeScript(vanilla) + pdf.js. 배포 대상은 Windows(폐쇄망), 개발은 macOS.
구조와 스택은 `../rust_ssh_term`(termtree)을 따른다.

## 구조
- `src-tauri/src/convert.rs` 문서 → PDF. Windows: MS Office COM(`office_win.rs`, Rust에서 IDispatch 직접 호출, `ExportAsFixedFormat`) → LibreOffice. macOS: LibreOffice → MS Office(AppleScript).
  HTML은 Edge/Chrome headless `--print-to-pdf`가 먼저. 복사본에 `<base href=원본 폴더>`와 `@page{size:A4}`를 넣어 상대 경로 이미지와 A4 유지(mht는 그대로).
  원본은 작업 폴더로 복사한 뒤 변환해 잠그거나 고치지 않는다. 변환 결과는 캐시(경로+크기+수정시각)로 재사용.
- `src-tauri/src/stamp.rs` lopdf로 페이지에 이미지 XObject를 얹는다(원본 내용은 `q … Q`로 감싸 그대로 둠, 벡터 유지).
  위치 행렬(`cm`)은 프론트가 pdf.js viewport의 `convertToPdfPoint`로 계산해 보낸다 → 페이지 박스 원점·/Rotate 처리됨.
- `src-tauri/src/signatures.rs` 서명 PNG 보관(앱 데이터 `signatures/`), 흰 배경 제거·여백 자르기.
- 프론트: `viewer.ts`(pdf.js legacy 빌드, 지연 렌더), `overlays.ts`(놓기·이동·크기), `raster.ts`(텍스트·날짜·체크를 PNG로 → 화면과 PDF가 같음),
  `presets.ts`(서명 위치 저장·파일 이름이 비슷하면 제안), `sidebar.ts`, `dialogs.ts`, `main.ts`.

## 규칙
- 에러는 `AppError { user_message, detail }`: 사용자 메시지(한국어)와 로그 상세를 구분.
- 폐쇄망 배포: CDN·외부 네트워크 리소스 금지. pdf.js cmaps/standard_fonts/wasm은 `scripts/copy-pdfjs-assets.mjs`가 `public/pdfjs`로 복사.
- UI 색·크기는 `design/tokens.css`(`--ds-*`)에 먼저 추가하고 쓴다.
- 이미 열려 있는 사용자의 Office 창은 절대 닫지 않는다(문서가 없던 인스턴스만 Quit).
- Windows에서 PowerShell·cmd·VBScript 등 스크립트 실행기를 쓰지 않는다(회사 보안 정책에 막힘).

## 확인 명령
- Rust: `cd src-tauri && cargo clippy --all-targets && cargo test --lib`
- Windows 크로스: `cd src-tauri && cargo xwin clippy --target x86_64-pc-windows-msvc --all-targets`
- 프론트: `npx tsc --noEmit`
- 실행: `npx tauri dev` (Vite 포트 5791)
- 서명 위치 E2E: `cargo run --example stamp_check -- gen <dir>` 로 회전(0/90/180/270)·원점 이동 PDF를 만들고,
  pdf.js로 계산한 행렬로 `stamp_check stamp …` → PDFKit으로 렌더해 위치 비교(`sips`는 /Rotate·MediaBox 원점을 무시하므로 쓰지 말 것).
