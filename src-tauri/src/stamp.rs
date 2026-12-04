//! Put images (signatures, rasterised text) onto existing PDF pages.
//!
//! The original page content is kept as is (still vector, still searchable): every
//! page that gets an image has its content wrapped as `q <original> Q` and a new
//! content stream appended that draws image XObjects with a `cm` matrix.
//! The matrix is computed by the frontend from pdf.js' viewport, so page boxes
//! and `/Rotate` are already accounted for.

use std::collections::{BTreeMap, HashMap};
use std::io::Write;
use std::path::Path;

use lopdf::{Dictionary, Document, Object, ObjectId, Stream, dictionary};
use serde::Deserialize;

use crate::error::{AppError, AppResult};

/// One image drawn on one page.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Placement {
    /// 0-based page index.
    pub page: u32,
    /// PDF `cm` operands mapping the unit square (image space) to page user space.
    pub matrix: [f64; 6],
    /// Index into the image list.
    pub image: usize,
}

/// Decoded image ready to become an XObject.
pub struct RasterImage {
    width: u32,
    height: u32,
    rgb: Vec<u8>,
    /// `None` when fully opaque.
    alpha: Option<Vec<u8>>,
}

pub fn decode_image(bytes: &[u8]) -> AppResult<RasterImage> {
    let img = image::load_from_memory(bytes)
        .map_err(|e| AppError::new("이미지를 읽을 수 없습니다.", e))?
        .to_rgba8();
    let (width, height) = img.dimensions();
    let px = img.into_raw();
    let mut rgb = Vec::with_capacity(px.len() / 4 * 3);
    let mut alpha = Vec::with_capacity(px.len() / 4);
    let mut opaque = true;
    for p in px.as_chunks::<4>().0 {
        rgb.extend_from_slice(&p[..3]);
        alpha.push(p[3]);
        opaque &= p[3] == 255;
    }
    Ok(RasterImage {
        width,
        height,
        rgb,
        alpha: (!opaque).then_some(alpha),
    })
}

fn deflate(data: &[u8]) -> Vec<u8> {
    let mut enc = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
    // Writing into a Vec cannot fail.
    enc.write_all(data).expect("deflate into memory");
    enc.finish().expect("deflate into memory")
}

fn add_image(doc: &mut Document, img: &RasterImage) -> ObjectId {
    let mut dict = dictionary! {
        "Type" => "XObject",
        "Subtype" => "Image",
        "Width" => img.width as i64,
        "Height" => img.height as i64,
        "ColorSpace" => "DeviceRGB",
        "BitsPerComponent" => 8,
        "Filter" => "FlateDecode",
    };
    if let Some(alpha) = &img.alpha {
        let smask = Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Image",
                "Width" => img.width as i64,
                "Height" => img.height as i64,
                "ColorSpace" => "DeviceGray",
                "BitsPerComponent" => 8,
                "Filter" => "FlateDecode",
            },
            deflate(alpha),
        );
        let smask_id = doc.add_object(smask);
        dict.set("SMask", Object::Reference(smask_id));
    }
    doc.add_object(Stream::new(dict, deflate(&img.rgb)))
}

/// Short decimal for content streams (`12.5`, `0`, `-3.1416`).
fn num(v: f64) -> String {
    let v = if v.is_finite() { v } else { 0.0 };
    let s = format!("{v:.4}");
    let s = s.trim_end_matches('0').trim_end_matches('.');
    if s == "-0" || s.is_empty() { "0".into() } else { s.into() }
}

/// A key looked up on the page or inherited from its `/Pages` ancestors.
fn inherited(doc: &Document, page_id: ObjectId, key: &[u8]) -> Option<Object> {
    let mut cur = Some(page_id);
    for _ in 0..64 {
        let id = cur?;
        let dict = doc.get_dictionary(id).ok()?;
        if let Ok(v) = dict.get(key) {
            return Some(v.clone());
        }
        cur = dict.get(b"Parent").and_then(Object::as_reference).ok();
    }
    None
}

fn as_dict(doc: &Document, obj: Option<&Object>) -> Dictionary {
    match obj {
        Some(Object::Reference(id)) => doc.get_dictionary(*id).cloned().unwrap_or_default(),
        Some(Object::Dictionary(d)) => d.clone(),
        _ => Dictionary::new(),
    }
}

/// Draw `placements` onto `doc` in place.
pub fn stamp_document(doc: &mut Document, images: &[RasterImage], placements: &[Placement]) -> AppResult<()> {
    let pages = doc.get_pages(); // 1-based number -> id
    let mut by_page: BTreeMap<u32, Vec<&Placement>> = BTreeMap::new();
    for p in placements {
        if p.image >= images.len() {
            return Err(AppError::new("서명 정보가 올바르지 않습니다.", format!("image index {}", p.image)));
        }
        if !pages.contains_key(&(p.page + 1)) {
            return Err(AppError::new(
                "문서에 없는 페이지에 서명이 놓여 있습니다. 문서를 다시 불러오세요.",
                format!("page {} of {}", p.page, pages.len()),
            ));
        }
        by_page.entry(p.page).or_default().push(p);
    }
    if by_page.is_empty() {
        return Ok(());
    }

    let mut image_ids: HashMap<usize, ObjectId> = HashMap::new();
    let save_id = doc.add_object(Stream::new(Dictionary::new(), b"q\n".to_vec()));

    for (page, list) in by_page {
        let page_id = pages[&(page + 1)];

        // Resources: copy the effective (possibly inherited / indirect) dictionary onto the page.
        let mut resources = as_dict(doc, inherited(doc, page_id, b"Resources").as_ref());
        let mut xobjects = as_dict(doc, resources.get(b"XObject").ok());
        let mut names: HashMap<usize, String> = HashMap::new();
        let mut ops = String::from("Q\n");
        for p in list {
            let id = match image_ids.get(&p.image) {
                Some(id) => *id,
                None => {
                    let id = add_image(doc, &images[p.image]);
                    image_ids.insert(p.image, id);
                    id
                }
            };
            let name = names
                .entry(p.image)
                .or_insert_with(|| {
                    let mut n = 0;
                    loop {
                        let name = format!("DsIm{n}");
                        if !xobjects.has(name.as_bytes()) {
                            xobjects.set(name.clone(), Object::Reference(id));
                            break name;
                        }
                        n += 1;
                    }
                })
                .clone();
            let m = p.matrix;
            ops.push_str(&format!(
                "q {} {} {} {} {} {} cm /{name} Do Q\n",
                num(m[0]),
                num(m[1]),
                num(m[2]),
                num(m[3]),
                num(m[4]),
                num(m[5])
            ));
        }
        resources.set("XObject", Object::Dictionary(xobjects));
        let ours_id = doc.add_object(Stream::new(Dictionary::new(), ops.into_bytes()));

        let existing = doc.get_dictionary(page_id).ok().and_then(|d| d.get(b"Contents").ok().cloned());
        let mut contents = vec![Object::Reference(save_id)];
        match existing {
            Some(Object::Reference(id)) => match doc.get_object(id) {
                Ok(Object::Array(a)) => contents.extend(a.iter().cloned()),
                Ok(_) => contents.push(Object::Reference(id)),
                Err(_) => {}
            },
            Some(Object::Array(a)) => contents.extend(a),
            Some(s @ Object::Stream(_)) => contents.push(Object::Reference(doc.add_object(s))),
            _ => {}
        }
        contents.push(Object::Reference(ours_id));

        let page_dict = doc
            .get_object_mut(page_id)
            .and_then(Object::as_dict_mut)
            .map_err(|e| AppError::new("PDF 페이지 구조를 읽을 수 없습니다.", e))?;
        page_dict.set("Resources", Object::Dictionary(resources));
        page_dict.set("Contents", Object::Array(contents));
    }
    Ok(())
}

pub fn load_pdf(path: &Path) -> AppResult<Document> {
    let mut doc = Document::load(path).map_err(|e| AppError::new("PDF 파일을 열 수 없습니다.", e))?;
    if doc.is_encrypted() {
        if doc.decrypt("").is_err() {
            return Err(AppError::new(
                "암호가 걸린 PDF는 서명할 수 없습니다. 암호를 푼 PDF로 다시 저장해 여세요.",
                "encrypted pdf",
            ));
        }
        doc.trailer.remove(b"Encrypt");
    }
    Ok(doc)
}

/// Read `src`, stamp, write `dst` (via a temp file, so `src == dst` is fine).
pub fn stamp_file(src: &Path, dst: &Path, images: &[Vec<u8>], placements: &[Placement]) -> AppResult<()> {
    let mut doc = load_pdf(src)?;
    let decoded = images.iter().map(|b| decode_image(b)).collect::<AppResult<Vec<_>>>()?;
    stamp_document(&mut doc, &decoded, placements)?;
    let tmp = dst.with_extension("pdf.dsign-tmp");
    let write = |doc: &mut Document| -> std::io::Result<()> {
        let mut f = std::io::BufWriter::new(std::fs::File::create(&tmp)?);
        doc.save_to(&mut f)?;
        f.into_inner().map_err(|e| e.into_error())?.sync_all()
    };
    if let Err(e) = write(&mut doc) {
        let _ = std::fs::remove_file(&tmp);
        return Err(AppError::new(
            "PDF를 저장할 수 없습니다. 같은 이름의 파일이 다른 프로그램에서 열려 있지 않은지 확인하세요.",
            e,
        ));
    }
    std::fs::rename(&tmp, dst).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        AppError::new(
            "PDF를 저장할 수 없습니다. 같은 이름의 파일이 다른 프로그램에서 열려 있지 않은지 확인하세요.",
            e,
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(w: u32, h: u32, alpha: u8) -> Vec<u8> {
        let img = image::RgbaImage::from_pixel(w, h, image::Rgba([10, 20, 200, alpha]));
        let mut out = std::io::Cursor::new(Vec::new());
        img.write_to(&mut out, image::ImageFormat::Png).unwrap();
        out.into_inner()
    }

    /// Two pages; resources inherited from /Pages via a reference, page 2 has a Contents array.
    fn sample() -> Document {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let c1 = doc.add_object(Stream::new(Dictionary::new(), b"0 0 m 10 10 l S".to_vec()));
        let c2a = doc.add_object(Stream::new(Dictionary::new(), b"1 0 0 1 50 50 cm".to_vec()));
        let c2b = doc.add_object(Stream::new(Dictionary::new(), b"0 0 m 5 5 l S".to_vec()));
        let xo = doc.add_object(dictionary! { "DsIm0" => Object::Null });
        let res = doc.add_object(dictionary! { "XObject" => Object::Reference(xo) });
        let p1 = doc.add_object(dictionary! { "Type" => "Page", "Parent" => pages_id, "Contents" => c1 });
        let p2 = doc.add_object(dictionary! {
            "Type" => "Page", "Parent" => pages_id,
            "Contents" => vec![Object::Reference(c2a), Object::Reference(c2b)],
        });
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! {
                "Type" => "Pages",
                "Kids" => vec![p1.into(), p2.into()],
                "Count" => 2,
                "MediaBox" => vec![0.into(), 0.into(), 595.into(), 842.into()],
                "Resources" => res,
            }),
        );
        let catalog = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
        doc.trailer.set("Root", catalog);
        doc
    }

    #[test]
    fn number_format() {
        assert_eq!(num(12.5), "12.5");
        assert_eq!(num(0.0), "0");
        assert_eq!(num(-0.00001), "0");
        assert_eq!(num(100.0), "100");
        assert_eq!(num(f64::NAN), "0");
    }

    #[test]
    fn stamps_and_roundtrips() {
        let mut doc = sample();
        let imgs = vec![decode_image(&png(4, 2, 128)).unwrap(), decode_image(&png(3, 3, 255)).unwrap()];
        assert!(imgs[0].alpha.is_some() && imgs[1].alpha.is_none());
        let placements = vec![
            Placement { page: 0, matrix: [100.0, 0.0, 0.0, 50.0, 400.0, 80.0], image: 0 },
            Placement { page: 1, matrix: [100.0, 0.0, 0.0, 50.0, 10.0, 10.0], image: 0 },
            Placement { page: 1, matrix: [20.0, 0.0, 0.0, 20.0, 10.0, 10.0], image: 1 },
        ];
        stamp_document(&mut doc, &imgs, &placements).unwrap();

        let mut bytes = Vec::new();
        doc.save_to(&mut bytes).unwrap();
        let doc = Document::load_mem(&bytes).unwrap();
        let pages = doc.get_pages();

        for (n, expected_contents) in [(1u32, 3usize), (2, 4)] {
            let page = doc.get_dictionary(pages[&n]).unwrap();
            let contents = page.get(b"Contents").unwrap().as_array().unwrap();
            assert_eq!(contents.len(), expected_contents, "page {n}");
            let first = doc.get_object(contents[0].as_reference().unwrap()).unwrap().as_stream().unwrap();
            assert_eq!(first.content, b"q\n");
            let last = doc.get_object(contents.last().unwrap().as_reference().unwrap()).unwrap();
            let ops = String::from_utf8(last.as_stream().unwrap().content.clone()).unwrap();
            assert!(ops.starts_with("Q\n"));
            // The inherited XObject dict already had DsIm0: our image must use another name.
            assert!(ops.contains("cm /DsIm1 Do Q"), "{ops}");
            let res = page.get(b"Resources").unwrap().as_dict().unwrap();
            let xo = res.get(b"XObject").unwrap().as_dict().unwrap();
            assert!(xo.has(b"DsIm0"), "existing entries kept");
            let img = doc.get_object(xo.get(b"DsIm1").unwrap().as_reference().unwrap()).unwrap();
            let img = img.as_stream().unwrap();
            assert_eq!(img.dict.get(b"Subtype").unwrap().as_name().unwrap(), b"Image");
        }
        let p2 = doc.get_dictionary(pages[&2]).unwrap();
        let last = p2.get(b"Contents").unwrap().as_array().unwrap().last().unwrap().clone();
        let ops = String::from_utf8(doc.get_object(last.as_reference().unwrap()).unwrap().as_stream().unwrap().content.clone()).unwrap();
        assert!(ops.contains("q 20 0 0 20 10 10 cm /DsIm2 Do Q"), "{ops}");
        // Same image on two pages -> one XObject (+ its SMask), not two.
        let images = doc
            .objects
            .values()
            .filter(|o| o.as_stream().is_ok_and(|s| s.dict.get(b"Subtype").is_ok_and(|v| v.as_name().is_ok_and(|n| n == b"Image"))))
            .count();
        assert_eq!(images, 3);
    }

    #[test]
    fn rejects_missing_page() {
        let mut doc = sample();
        let imgs = vec![decode_image(&png(1, 1, 255)).unwrap()];
        let err = stamp_document(&mut doc, &imgs, &[Placement { page: 5, matrix: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0], image: 0 }]);
        assert!(err.is_err());
    }

    #[test]
    fn stamp_file_same_path() {
        let dir = std::env::temp_dir().join(format!("dsign-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("a.pdf");
        sample().save(&path).unwrap();
        stamp_file(&path, &path, &[png(2, 2, 255)], &[Placement { page: 0, matrix: [10.0, 0.0, 0.0, 10.0, 0.0, 0.0], image: 0 }]).unwrap();
        let doc = Document::load(&path).unwrap();
        assert_eq!(doc.get_pages().len(), 2);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
