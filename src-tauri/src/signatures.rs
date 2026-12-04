//! The user's signature images: `<app data>/signatures/<id>.png` + `index.json`.
//!
//! Imported images can have their white background made transparent and their
//! margins trimmed, so a scanned / photographed signature sits cleanly on a form.

use std::io::Cursor;
use std::path::{Path, PathBuf};

use base64::Engine as _;
use image::{Rgba, RgbaImage};
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};

const MAX_SIDE: u32 = 1600;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Entry {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignatureInfo {
    pub id: String,
    pub name: String,
    pub width: u32,
    pub height: u32,
    /// `data:image/png;base64,...`
    pub data_url: String,
}

pub struct Signatures {
    dir: PathBuf,
}

impl Signatures {
    pub fn new(data_dir: &Path) -> Self {
        Self { dir: data_dir.join("signatures") }
    }

    fn index_path(&self) -> PathBuf {
        self.dir.join("index.json")
    }

    fn read_index(&self) -> Vec<Entry> {
        std::fs::read(self.index_path())
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    fn write_index(&self, list: &[Entry]) -> AppResult<()> {
        std::fs::create_dir_all(&self.dir).map_err(|e| AppError::new("서명 폴더를 만들 수 없습니다.", e))?;
        let json = serde_json::to_vec_pretty(list).map_err(|e| AppError::new("서명 목록을 저장할 수 없습니다.", e))?;
        std::fs::write(self.index_path(), json).map_err(|e| AppError::new("서명 목록을 저장할 수 없습니다.", e))
    }

    fn png_path(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.png"))
    }

    pub fn list(&self) -> Vec<SignatureInfo> {
        self.read_index()
            .into_iter()
            .filter_map(|e| {
                let bytes = std::fs::read(self.png_path(&e.id)).ok()?;
                let (width, height) = image::ImageReader::new(Cursor::new(&bytes))
                    .with_guessed_format()
                    .ok()?
                    .into_dimensions()
                    .ok()?;
                Some(SignatureInfo {
                    id: e.id,
                    name: e.name,
                    width,
                    height,
                    data_url: format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)),
                })
            })
            .collect()
    }

    fn add(&self, name: &str, img: RgbaImage) -> AppResult<String> {
        std::fs::create_dir_all(&self.dir).map_err(|e| AppError::new("서명 폴더를 만들 수 없습니다.", e))?;
        let id = format!(
            "s{}",
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
        );
        img.save_with_format(self.png_path(&id), image::ImageFormat::Png)
            .map_err(|e| AppError::new("서명 이미지를 저장할 수 없습니다.", e))?;
        let mut list = self.read_index();
        let name = name.trim();
        list.push(Entry { id: id.clone(), name: if name.is_empty() { "서명".into() } else { name.into() } });
        self.write_index(&list)?;
        Ok(id)
    }

    pub fn import_file(&self, path: &Path, name: &str, clean: bool) -> AppResult<String> {
        let bytes = std::fs::read(path).map_err(|e| AppError::new("이미지 파일을 읽을 수 없습니다.", e))?;
        self.import_bytes(&bytes, name, clean)
    }

    pub fn import_bytes(&self, bytes: &[u8], name: &str, clean: bool) -> AppResult<String> {
        let img = image::load_from_memory(bytes)
            .map_err(|e| AppError::new("PNG 또는 JPG 이미지만 서명으로 쓸 수 있습니다.", e))?
            .to_rgba8();
        let img = prepare(img, clean)?;
        self.add(name, img)
    }

    pub fn import_base64_png(&self, b64: &str, name: &str) -> AppResult<String> {
        let raw = b64.split_once(',').map(|(_, d)| d).unwrap_or(b64);
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(raw)
            .map_err(|e| AppError::new("그린 서명을 읽을 수 없습니다.", e))?;
        // Drawn on a transparent canvas: only trim.
        self.import_bytes(&bytes, name, false)
    }

    pub fn delete(&self, id: &str) -> AppResult<()> {
        let mut list = self.read_index();
        list.retain(|e| e.id != id);
        self.write_index(&list)?;
        let _ = std::fs::remove_file(self.png_path(id));
        Ok(())
    }

    pub fn rename(&self, id: &str, name: &str) -> AppResult<()> {
        let mut list = self.read_index();
        if let Some(e) = list.iter_mut().find(|e| e.id == id) {
            e.name = name.trim().to_string();
        }
        self.write_index(&list)
    }
}

/// Optional white -> transparent, then trim to the ink and cap the size.
fn prepare(mut img: RgbaImage, clean: bool) -> AppResult<RgbaImage> {
    if clean {
        remove_white(&mut img);
    }
    let img = trim(img).ok_or_else(|| AppError::new("이미지에 서명으로 보이는 부분이 없습니다.", "empty after trim"))?;
    let (w, h) = img.dimensions();
    if w.max(h) > MAX_SIDE {
        let s = MAX_SIDE as f64 / w.max(h) as f64;
        let nw = ((w as f64 * s).round() as u32).max(1);
        let nh = ((h as f64 * s).round() as u32).max(1);
        return Ok(image::imageops::resize(&img, nw, nh, image::imageops::FilterType::Lanczos3));
    }
    Ok(img)
}

/// Light pixels become transparent; the anti-aliased edge fades instead of leaving a halo.
fn remove_white(img: &mut RgbaImage) {
    const OPAQUE_BELOW: f32 = 170.0;
    const CLEAR_ABOVE: f32 = 235.0;
    for p in img.pixels_mut() {
        let Rgba([r, g, b, a]) = *p;
        let light = r.min(g).min(b) as f32;
        let keep = ((CLEAR_ABOVE - light) / (CLEAR_ABOVE - OPAQUE_BELOW)).clamp(0.0, 1.0);
        let a2 = (a as f32 * keep).round() as u8;
        if a2 < a {
            // Darken the ink a little where it was blended with paper.
            let k = if keep > 0.0 { 1.0 / keep.max(0.35) } else { 1.0 };
            let ink = |c: u8| (255.0 - (255.0 - c as f32) * k).clamp(0.0, 255.0) as u8;
            *p = Rgba([ink(r), ink(g), ink(b), a2]);
        }
    }
}

/// Crop to the bounding box of visible pixels plus a small margin.
fn trim(img: RgbaImage) -> Option<RgbaImage> {
    let (w, h) = img.dimensions();
    let (mut x0, mut y0, mut x1, mut y1) = (w, h, 0u32, 0u32);
    for (x, y, p) in img.enumerate_pixels() {
        if p[3] > 12 {
            x0 = x0.min(x);
            y0 = y0.min(y);
            x1 = x1.max(x);
            y1 = y1.max(y);
        }
    }
    if x0 > x1 || y0 > y1 {
        return None;
    }
    let pad = ((x1 - x0).max(y1 - y0) / 40).max(2);
    let x0 = x0.saturating_sub(pad);
    let y0 = y0.saturating_sub(pad);
    let x1 = (x1 + pad).min(w - 1);
    let y1 = (y1 + pad).min(h - 1);
    Some(image::imageops::crop_imm(&img, x0, y0, x1 - x0 + 1, y1 - y0 + 1).to_image())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn white_background_is_removed_and_trimmed() {
        let mut img = RgbaImage::from_pixel(200, 100, Rgba([255, 255, 255, 255]));
        for x in 50..150 {
            for y in 40..60 {
                img.put_pixel(x, y, Rgba([20, 20, 30, 255]));
            }
        }
        let out = prepare(img, true).unwrap();
        let (w, h) = out.dimensions();
        assert!((100..120).contains(&w), "{w}");
        assert!((20..40).contains(&h), "{h}");
        assert_eq!(out.get_pixel(0, 0)[3], 0, "corner transparent");
        assert_eq!(out.get_pixel(w / 2, h / 2)[3], 255, "ink opaque");
    }

    #[test]
    fn blank_image_rejected() {
        let img = RgbaImage::from_pixel(50, 50, Rgba([255, 255, 255, 255]));
        assert!(prepare(img, true).is_err());
    }

    #[test]
    fn store_roundtrip() {
        let dir = std::env::temp_dir().join(format!("dsign-sig-{}", std::process::id()));
        let s = Signatures::new(&dir);
        let mut img = RgbaImage::from_pixel(30, 30, Rgba([0, 0, 0, 0]));
        img.put_pixel(10, 10, Rgba([0, 0, 0, 255]));
        let mut png = Cursor::new(Vec::new());
        img.write_to(&mut png, image::ImageFormat::Png).unwrap();
        let b64 = base64::engine::general_purpose::STANDARD.encode(png.into_inner());
        let id = s.import_base64_png(&format!("data:image/png;base64,{b64}"), "홍길동").unwrap();
        let list = s.list();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "홍길동");
        s.rename(&id, "결재").unwrap();
        assert_eq!(s.list()[0].name, "결재");
        s.delete(&id).unwrap();
        assert!(s.list().is_empty());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
