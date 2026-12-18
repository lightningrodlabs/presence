//! The frame the page reads: a 10-byte header and a JPEG, and the slot that
//! holds only the newest one.
//!
//! Header, version 1, little-endian: byte 0 = 1; byte 1 = flags (bit 0 is
//! set on a repeated frame); bytes 2-3 width; 4-5 height; 6-9 seq. Seq starts
//! at 1.

use std::sync::Mutex;
use tokio::sync::Notify;

pub const HEADER_LEN: usize = 10;
const VERSION: u8 = 1;
const FLAG_REPEAT: u8 = 1;

pub fn encode(w: u16, h: u16, seq: u32, repeat: bool, jpeg: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(HEADER_LEN + jpeg.len());
    out.push(VERSION);
    out.push(if repeat { FLAG_REPEAT } else { 0 });
    out.extend_from_slice(&w.to_le_bytes());
    out.extend_from_slice(&h.to_le_bytes());
    out.extend_from_slice(&seq.to_le_bytes());
    out.extend_from_slice(jpeg);
    out
}

/// The slot was ended.
#[derive(Debug, PartialEq, Eq)]
pub struct Ended;

struct State {
    frame: Option<(u16, u16, Vec<u8>)>,
    encoded: Vec<u8>,
    seq: u32,
    ended: bool,
}

#[derive(Default)]
pub struct FrameSlot {
    state: Mutex<Option<State>>,
    notify: Notify,
}

impl FrameSlot {
    pub fn new() -> Self {
        Self::default()
    }

    fn with<R>(&self, f: impl FnOnce(&mut State) -> R) -> R {
        let mut g = self.state.lock().unwrap();
        let s = g.get_or_insert(State { frame: None, encoded: Vec::new(), seq: 0, ended: false });
        f(s)
    }

    fn store(s: &mut State, w: u16, h: u16, jpeg: Vec<u8>, repeat: bool) {
        s.seq += 1;
        s.encoded = encode(w, h, s.seq, repeat, &jpeg);
        s.frame = Some((w, h, jpeg));
    }

    /// Replaces the held frame; the new frame takes the next seq.
    pub fn put(&self, w: u16, h: u16, jpeg: Vec<u8>) {
        self.with(|s| Self::store(s, w, h, jpeg, false));
        self.notify.notify_waiters();
    }

    /// Re-issues the held frame with a new seq and the repeat flag. False
    /// when the slot holds no frame.
    pub fn repeat(&self) -> bool {
        let done = self.with(|s| match s.frame.take() {
            Some((w, h, jpeg)) => {
                Self::store(s, w, h, jpeg, true);
                true
            }
            None => false,
        });
        if done {
            self.notify.notify_waiters();
        }
        done
    }

    /// The held frame once its seq is above `after_seq`, else waits.
    pub async fn next(&self, after_seq: u32) -> Result<Vec<u8>, Ended> {
        loop {
            // Created before the state is read, so a put between the read and
            // the await still wakes it.
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let got = self.with(|s| {
                if s.ended {
                    Some(Err(Ended))
                } else if s.seq > after_seq {
                    Some(Ok(s.encoded.clone()))
                } else {
                    None
                }
            });
            if let Some(r) = got {
                return r;
            }
            notified.await;
        }
    }

    /// Whether `end` was called.
    pub fn is_ended(&self) -> bool {
        self.with(|s| s.ended)
    }

    /// Ends the slot: every waiter and later call gets `Ended`.
    pub fn end(&self) {
        self.with(|s| s.ended = true);
        self.notify.notify_waiters();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::time::Duration;

    #[test]
    fn header_round_trips() {
        assert_eq!(
            encode(1280, 800, 7, true, b"xy"),
            vec![1, 1, 0x00, 0x05, 0x20, 0x03, 7, 0, 0, 0, b'x', b'y']
        );
        assert_eq!(encode(1, 2, 3, false, b"")[1], 0);
    }

    #[tokio::test]
    async fn slot_keeps_only_the_newest() {
        let s = FrameSlot::new();
        s.put(2, 2, b"a".to_vec());
        s.put(2, 2, b"b".to_vec());
        let f = s.next(0).await.unwrap();
        assert_eq!(&f[6..10], &2u32.to_le_bytes());
        assert_eq!(&f[HEADER_LEN..], b"b");
    }

    #[tokio::test]
    async fn next_waits_for_a_seq_above_after_seq() {
        let s = Arc::new(FrameSlot::new());
        s.put(2, 2, b"a".to_vec());
        assert!(tokio::time::timeout(Duration::from_millis(50), s.next(1)).await.is_err());
        let s2 = s.clone();
        let t = tokio::spawn(async move { s2.next(1).await });
        tokio::time::sleep(Duration::from_millis(20)).await;
        s.put(2, 2, b"b".to_vec());
        let f = t.await.unwrap().unwrap();
        assert_eq!(&f[HEADER_LEN..], b"b");
    }

    #[tokio::test]
    async fn repeat_gets_a_new_seq_and_the_flag() {
        let s = FrameSlot::new();
        s.put(4, 6, b"a".to_vec());
        assert!(s.repeat());
        let f = s.next(1).await.unwrap();
        assert_eq!(f[1], 1);
        assert_eq!(&f[6..10], &2u32.to_le_bytes());
        assert_eq!(&f[HEADER_LEN..], b"a");
    }

    #[test]
    fn repeat_on_an_empty_slot_is_false() {
        assert!(!FrameSlot::new().repeat());
    }

    #[tokio::test]
    async fn end_rejects_open_and_later_calls() {
        let s = Arc::new(FrameSlot::new());
        let s2 = s.clone();
        let t = tokio::spawn(async move { s2.next(0).await });
        tokio::time::sleep(Duration::from_millis(20)).await;
        s.end();
        assert_eq!(t.await.unwrap(), Err(Ended));
        assert_eq!(s.next(0).await, Err(Ended));
        assert!(s.is_ended());
    }
}
