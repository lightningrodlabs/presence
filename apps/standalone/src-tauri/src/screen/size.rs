//! The size of a captured frame sent to peers. Gives the same answers as
//! `fitDimensions` in `packages/signals-media/src/filmstrip-worker.ts`; both
//! are held to `fixtures/fit-dimensions.json`.

/// Keeps the aspect ratio with the long edge at `side`, never larger than the
/// source. Each edge is rounded down to even and at least 2; a scaled-down
/// long edge is exactly `side` (rounded down to even).
pub fn fit_dimensions(bw: u32, bh: u32, side: u32) -> (u32, u32) {
    let even = |v: f64| -> u32 { ((v / 2.0).floor() as u32 * 2).max(2) };
    let long = bw.max(bh);
    if long <= side {
        return (even(bw as f64), even(bh as f64));
    }
    let scale = side as f64 / long as f64;
    if bw == long {
        (even(side as f64), even(bh as f64 * scale))
    } else {
        (even(bw as f64 * scale), even(side as f64))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize)]
    struct Row {
        bw: u32,
        bh: u32,
        side: u32,
        w: u32,
        h: u32,
    }

    #[test]
    fn fit_dimensions_agrees_with_the_shared_fixture() {
        let rows: Vec<Row> = serde_json::from_str(include_str!(
            "../../../../../packages/signals-media/src/__tests__/fixtures/fit-dimensions.json"
        ))
        .unwrap();
        assert!(!rows.is_empty());
        for r in rows {
            assert_eq!(fit_dimensions(r.bw, r.bh, r.side), (r.w, r.h), "{}x{} @{}", r.bw, r.bh, r.side);
        }
    }
}
