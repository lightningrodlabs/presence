//! Which renditions a source of a given size is published in.
use crate::VideoConfig;

/// One published rendition.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rung {
    pub name: String,
    pub width: u32,
    pub height: u32,
}

/// The heights below the source that a ladder can hold.
const STANDARD_HEIGHTS: [u32; 2] = [180, 360];

/// The renditions for a source, lowest first. The source's own size is the top
/// rung, and each standard height under the source's height is a rung below it.
/// A lower rung keeps the source's shape, with an even width.
pub fn ladder_for(source: &VideoConfig) -> Vec<Rung> {
    let rung = |width: u32, height: u32| Rung { name: format!("{height}p"), width, height };
    let width_at = |height: u32| {
        let exact = source.width as f64 * height as f64 / source.height as f64;
        ((exact / 2.0).round() as u32 * 2).max(2)
    };
    STANDARD_HEIGHTS
        .iter()
        .filter(|h| **h < source.height)
        .map(|&h| rung(width_at(h), h))
        .chain([rung(source.width, source.height)])
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ladder_rungs_are_the_standard_heights_at_or_under_the_source() {
        let h = |w, h| {
            ladder_for(&VideoConfig { width: w, height: h, fps: 30 })
                .iter()
                .map(|r| (r.width, r.height))
                .collect::<Vec<_>>()
        };
        assert_eq!(h(1280, 720), [(320, 180), (640, 360), (1280, 720)]);
        assert_eq!(h(640, 360), [(320, 180), (640, 360)]);
        assert_eq!(h(320, 180), [(320, 180)]);
        assert_eq!(h(854, 480), [(320, 180), (640, 360), (854, 480)]);
        assert_eq!(h(160, 90), [(160, 90)]);
        // A rung keeps the source's shape and is never wider than the source.
        assert_eq!(h(640, 480), [(240, 180), (480, 360), (640, 480)]);
        assert_eq!(h(360, 640), [(102, 180), (202, 360), (360, 640)]);
    }

    #[test]
    fn rung_names_are_the_height_with_p() {
        let names: Vec<_> = ladder_for(&VideoConfig { width: 1280, height: 720, fps: 30 })
            .into_iter()
            .map(|r| r.name)
            .collect();
        assert_eq!(names, ["180p", "360p", "720p"]);
    }
}
