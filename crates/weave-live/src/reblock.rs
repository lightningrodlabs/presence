//! Cuts decoded audio into blocks of one size. The decoder's first frame is
//! short (the codec trims its lead-in), and a reader plays whole blocks.

/// Holds the samples that do not fill a block yet.
#[derive(Debug, Default)]
pub struct Reblock {
    held: Vec<f32>,
}

impl Reblock {
    /// Adds `samples` and returns every block of `size` that is now full, in order.
    pub fn push(&mut self, samples: &[f32], size: usize) -> Vec<Vec<f32>> {
        self.held.extend_from_slice(samples);
        let full = self.held.len() / size * size;
        let rest = self.held.split_off(full);
        let blocks = self.held.chunks_exact(size).map(<[f32]>::to_vec).collect();
        self.held = rest;
        blocks
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_come_out_whole_and_in_order() {
        let ramp = |from: usize, n: usize| (from..from + n).map(|k| k as f32).collect::<Vec<_>>();
        let mut r = Reblock::default();
        // (samples in, blocks out as (first sample, length))
        let table: [(Vec<f32>, Vec<(f32, usize)>); 5] = [
            (ramp(0, 3), vec![]),
            (ramp(3, 4), vec![(0.0, 4)]),
            (ramp(7, 1), vec![(4.0, 4)]),
            (ramp(8, 9), vec![(8.0, 4), (12.0, 4)]),
            (vec![], vec![]),
        ];
        for (input, expected) in table {
            let out: Vec<(f32, usize)> = r.push(&input, 4).iter().map(|b| (b[0], b.len())).collect();
            assert_eq!(out, expected);
        }
    }
}
