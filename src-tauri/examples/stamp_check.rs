//! End-to-end check helper for the stamping geometry (see docs/TESTING.md).
//!   stamp_check gen <dir>                        -> rot0.pdf, rot90.pdf, rot180.pdf, rot270.pdf
//!   stamp_check stamp <in> <out> <png> a b c d e f
use lopdf::{Document, Object, Stream, dictionary};

fn generate(dir: &str) {
    for rot in [0i64, 90, 180, 270] {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        // Box with a non-zero origin: 612 x 792 at (100, 200).
        let content = doc.add_object(Stream::new(dictionary! {}, b"0 0 1 RG 4 w 110 210 592 772 re S".to_vec()));
        let page = doc.add_object(dictionary! {
            "Type" => "Page", "Parent" => pages_id, "Contents" => content, "Rotate" => rot,
        });
        let mb = vec![100.into(), 200.into(), 712.into(), 992.into()];
        doc.objects.insert(pages_id, Object::Dictionary(dictionary! {
            "Type" => "Pages", "Kids" => vec![page.into()], "Count" => 1, "MediaBox" => mb,
        }));
        let cat = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
        doc.trailer.set("Root", cat);
        doc.save(format!("{dir}/rot{rot}.pdf")).unwrap();
    }
}

fn main() {
    let a: Vec<String> = std::env::args().collect();
    match a[1].as_str() {
        "gen" => generate(&a[2]),
        "stamp" => {
            let m: Vec<f64> = a[5..11].iter().map(|s| s.parse().unwrap()).collect();
            let png = std::fs::read(&a[4]).unwrap();
            let p = dsign_lib::stamp::Placement { page: 0, matrix: [m[0], m[1], m[2], m[3], m[4], m[5]], image: 0 };
            dsign_lib::stamp::stamp_file(a[2].as_ref(), a[3].as_ref(), &[png], &[p]).unwrap();
        }
        _ => panic!("usage"),
    }
}
