//! The binary message that carries one video frame or one audio block.
//! `fixtures/wire.json` pins the format for this crate and for the page's codec.

pub const HEADER_BYTES: usize = 12;
pub const KIND_VIDEO: u8 = 1;
pub const KIND_AUDIO: u8 = 2;
/// Samples in one audio block: 20 ms at 48 kHz.
pub const AUDIO_SAMPLES: usize = 960;
/// Bounds one inbound message: the header plus one 1920x1080 I420 frame. Not a liveness threshold.
pub const MAX_MESSAGE_BYTES: usize = HEADER_BYTES + 1920 * 1080 * 3 / 2;

/// One piece of media. `sub` is the subscription it came from, or 0 from the page.
#[derive(Debug, Clone, PartialEq)]
pub enum Media {
    Video { sub: u32, width: u16, height: u16, data: Vec<u8> },
    Audio { sub: u32, samples: Vec<f32> },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WireError {
    TooShort,
    UnknownKind(u8),
    VideoLength { expected: usize, got: usize },
    /// A side that is zero or odd: I420 halves each side for the chroma planes.
    VideoSize { width: u16, height: u16 },
    AudioLength { got: usize },
}

fn header(kind: u8, width: u16, height: u16, sub: u32, payload: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(HEADER_BYTES + payload);
    out.extend([kind, 0]);
    out.extend(width.to_le_bytes());
    out.extend(height.to_le_bytes());
    out.extend([0, 0]);
    out.extend(sub.to_le_bytes());
    out
}

pub fn encode(media: &Media) -> Vec<u8> {
    match media {
        Media::Video { sub, width, height, data } => {
            let mut out = header(KIND_VIDEO, *width, *height, *sub, data.len());
            out.extend(data);
            out
        }
        Media::Audio { sub, samples } => {
            let mut out = header(KIND_AUDIO, 0, 0, *sub, samples.len() * 4);
            out.extend(samples.iter().flat_map(|s| s.to_le_bytes()));
            out
        }
    }
}

pub fn decode(bytes: &[u8]) -> Result<Media, WireError> {
    if bytes.len() < HEADER_BYTES {
        return Err(WireError::TooShort);
    }
    let (head, payload) = bytes.split_at(HEADER_BYTES);
    let u16_at = |i: usize| u16::from_le_bytes([head[i], head[i + 1]]);
    let sub = u32::from_le_bytes([head[8], head[9], head[10], head[11]]);
    match head[0] {
        KIND_VIDEO => {
            let (width, height) = (u16_at(2), u16_at(4));
            // `ui/src/host/live-wire.ts` holds the same rule.
            if width == 0 || height == 0 || width % 2 == 1 || height % 2 == 1 {
                return Err(WireError::VideoSize { width, height });
            }
            let expected = width as usize * height as usize * 3 / 2;
            if payload.len() != expected {
                return Err(WireError::VideoLength { expected, got: payload.len() });
            }
            Ok(Media::Video { sub, width, height, data: payload.to_vec() })
        }
        KIND_AUDIO => {
            if payload.len() != AUDIO_SAMPLES * 4 {
                return Err(WireError::AudioLength { got: payload.len() });
            }
            let samples = payload.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect();
            Ok(Media::Audio { sub, samples })
        }
        other => Err(WireError::UnknownKind(other)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unhex(s: &str) -> Vec<u8> {
        (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
    }

    #[test]
    fn each_fixture_case_decodes_to_its_fields_and_encodes_to_its_bytes() {
        let cases: serde_json::Value = serde_json::from_str(include_str!("../fixtures/wire.json")).unwrap();
        let cases = cases.as_array().unwrap();
        assert_eq!(cases.len(), 5);
        for case in cases {
            let name = case["name"].as_str().unwrap();
            let bytes = unhex(case["hex"].as_str().unwrap());
            let payload = unhex(case["payloadHex"].as_str().unwrap());
            let sub = case["sub"].as_u64().unwrap() as u32;
            if case["expect"] == "bad" {
                assert!(decode(&bytes).is_err(), "{name}");
                continue;
            }
            let expected = match case["kind"].as_str().unwrap() {
                "video" => Media::Video {
                    sub,
                    width: case["width"].as_u64().unwrap() as u16,
                    height: case["height"].as_u64().unwrap() as u16,
                    data: payload,
                },
                "audio" => Media::Audio {
                    sub,
                    samples: payload.chunks(4).map(|c| f32::from_le_bytes(c.try_into().unwrap())).collect(),
                },
                other => panic!("{other}"),
            };
            assert_eq!(decode(&bytes), Ok(expected.clone()), "{name}");
            assert_eq!(encode(&expected), bytes, "{name}");
        }
    }

    #[test]
    fn bad_input_is_an_error() {
        let video = |payload: usize| {
            let mut b = encode(&Media::Video { sub: 0, width: 4, height: 2, data: vec![0; 12] });
            b.truncate(HEADER_BYTES);
            b.extend(vec![0; payload]);
            b
        };
        let audio = |samples: usize| {
            let mut b = encode(&Media::Audio { sub: 0, samples: vec![0.0; AUDIO_SAMPLES] });
            b.truncate(HEADER_BYTES + samples * 4);
            b
        };
        // A payload as long as the odd size makes it, so only the size is wrong.
        let odd_video = |width: u16, height: u16| {
            let mut b = encode(&Media::Video { sub: 0, width, height, data: vec![] });
            b.extend(vec![0; width as usize * height as usize * 3 / 2]);
            b
        };
        let mut unknown = video(12);
        unknown[0] = 9;
        let table: Vec<(Vec<u8>, WireError)> = vec![
            (vec![], WireError::TooShort),
            (vec![1; 11], WireError::TooShort),
            (unknown, WireError::UnknownKind(9)),
            (video(11), WireError::VideoLength { expected: 12, got: 11 }),
            (video(13), WireError::VideoLength { expected: 12, got: 13 }),
            (audio(959), WireError::AudioLength { got: 3836 }),
            (audio(0), WireError::AudioLength { got: 0 }),
            (odd_video(3, 2), WireError::VideoSize { width: 3, height: 2 }),
            (odd_video(4, 3), WireError::VideoSize { width: 4, height: 3 }),
            (odd_video(0, 2), WireError::VideoSize { width: 0, height: 2 }),
            (odd_video(4, 0), WireError::VideoSize { width: 4, height: 0 }),
        ];
        for (bytes, error) in table {
            assert_eq!(decode(&bytes), Err(error));
        }
    }
}
