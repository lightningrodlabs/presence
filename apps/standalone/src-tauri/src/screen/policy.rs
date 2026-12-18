//! The pure decisions of native screen capture, compiled on every target
//! (the stub commands use the types): the spec and its bounds, the error
//! the commands reject with, availability, the portal retry rule and the
//! pacing step of the frame loop.

use serde::{Deserialize, Serialize};

/// The largest frame edge a receiver accepts: `FILMSTRIP_MAX_EDGE` in
/// `packages/signals-media/src/filmstrip-chunking.ts`. A larger edge would be
/// refused by every viewer, so the spec's `maxSide` is capped here.
pub const FILMSTRIP_MAX_EDGE: u32 = 2048;
/// Bounds of the capture period. Serve the capture cost (the shortest) and
/// the page's frame loop (the longest); NOT liveness.
pub const MIN_PERIOD_MS: u32 = 100;
pub const MAX_PERIOD_MS: u32 = 10_000;
const MIN_SIDE: u32 = 2;

/// What the page asks for: one frame per `period_ms`, the long edge at most
/// `max_side`, JPEG quality 0 to 1.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Spec {
    pub period_ms: u32,
    pub max_side: u32,
    pub jpeg_quality: f32,
}

/// The spec with its period and side inside their bounds.
pub fn capped_spec(spec: Spec) -> Spec {
    Spec {
        period_ms: spec.period_ms.clamp(MIN_PERIOD_MS, MAX_PERIOD_MS),
        max_side: spec.max_side.clamp(MIN_SIDE, FILMSTRIP_MAX_EDGE),
        jpeg_quality: spec.jpeg_quality,
    }
}

/// `jpegenc`'s quality (1 to 100) for a quality of 0 to 1. A NaN reads as
/// the lowest.
pub fn quality_percent(q: f32) -> i32 {
    // Float to int `as` saturates and maps NaN to 0; the clamp does the rest.
    ((q * 100.0).round() as i32).clamp(1, 100)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Availability {
    Native,
    Unavailable,
    NotApplicable,
}

/// `native` only on a Linux desktop build whose portal has ScreenCast and
/// whose GStreamer has every element the pipeline names.
pub fn decide_availability(
    linux_desktop: bool,
    portal_has_screencast: bool,
    missing_elements: &[&str],
) -> Availability {
    if !linux_desktop {
        Availability::NotApplicable
    } else if !portal_has_screencast || !missing_elements.is_empty() {
        Availability::Unavailable
    } else {
        Availability::Native
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Reason {
    Cancelled,
    Unavailable,
    Failed,
    Ended,
}

/// What a command rejects with: `{ reason, detail? }`
/// (`ui/src/host/native-screen-source.ts` reads `reason`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CaptureError {
    pub reason: Reason,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl CaptureError {
    pub fn new(reason: Reason, detail: impl Into<Option<String>>) -> Self {
        Self { reason, detail: detail.into() }
    }
}

/// How a portal open failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenErrorKind {
    /// The user closed the picker.
    Cancelled,
    /// No portal, or no ScreenCast backend.
    Unavailable,
    Failed,
}

/// The step of the portal flow a failure came from, in order. The dialog
/// shows during `Start`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum OpenStage {
    Connect,
    CreateSession,
    SelectSources,
    Start,
    OpenRemote,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenError {
    pub kind: OpenErrorKind,
    pub stage: OpenStage,
    /// The portal's error text; never a source name.
    pub detail: String,
}

impl From<OpenError> for CaptureError {
    fn from(e: OpenError) -> Self {
        let reason = match e.kind {
            OpenErrorKind::Cancelled => Reason::Cancelled,
            OpenErrorKind::Unavailable => Reason::Unavailable,
            OpenErrorKind::Failed => Reason::Failed,
        };
        CaptureError::new(reason, Some(e.detail))
    }
}

/// Whether the whole portal flow runs once more after attempt `attempt`
/// (0 is the first) failed. xdg-desktop-portal-gnome exits when idle, and
/// the first ScreenCast call after it is started again can fail with no
/// information (spikes/screen-capture-g6/RESULTS.md, finding 2). So the
/// first attempt is retried when it failed before the dialog showed and
/// was not a cancel; a cancel, or a failure at or after the dialog, never is.
pub fn should_retry_open(attempt: u32, error: &OpenError) -> bool {
    attempt == 0 && error.kind != OpenErrorKind::Cancelled && error.stage < OpenStage::Start
}

/// One step of the frame loop. Frames reach the slot at most once per
/// period: a new frame when the compositor sent one since the last frame
/// (the newest; older ones were dropped unconverted), else a repeat of the
/// last (R2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    /// Encode the newest captured buffer now.
    Encode,
    /// Re-issue the last frame now.
    Repeat,
    /// Nothing to do before this many ms have passed.
    Wait(u64),
    /// No frame yet: wait for the first captured buffer.
    WaitFirst,
}

/// The next step at `now_ms` (a monotonic clock), given when the last frame
/// went to the slot (`None` before the first), the period, and whether a
/// captured buffer is pending. The first buffer is encoded as soon as it
/// arrives; after that, a frame is due once per period, and at the due time
/// the pending buffer (always the newest) wins over a repeat, so the last
/// state of a burst of changes reaches the slot within one period even when
/// the compositor sends nothing after it.
pub fn decide_step(now_ms: u64, last_emit_ms: Option<u64>, period_ms: u64, pending: bool) -> Step {
    match last_emit_ms {
        None if pending => Step::Encode,
        None => Step::WaitFirst,
        Some(last) => {
            let due = last.saturating_add(period_ms);
            if now_ms < due {
                Step::Wait(due - now_ms)
            } else if pending {
                Step::Encode
            } else {
                Step::Repeat
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn availability_table() {
        use Availability::*;
        let rows: &[(bool, bool, &[&str], Availability)] = &[
            (false, true, &[], NotApplicable),
            (false, false, &["pipewiresrc"], NotApplicable),
            (true, false, &[], Unavailable),
            (true, true, &["pipewiresrc"], Unavailable),
            (true, false, &["jpegenc"], Unavailable),
            (true, true, &[], Native),
        ];
        for (linux, portal, missing, want) in rows {
            assert_eq!(decide_availability(*linux, *portal, missing), *want, "{linux} {portal} {missing:?}");
        }
    }

    #[test]
    fn availability_serializes_as_the_page_reads_it() {
        assert_eq!(serde_json::to_string(&Availability::NotApplicable).unwrap(), "\"not-applicable\"");
        assert_eq!(serde_json::to_string(&Availability::Native).unwrap(), "\"native\"");
    }

    #[test]
    fn quality_percent_table() {
        assert_eq!(quality_percent(0.6), 60);
        assert_eq!(quality_percent(0.0), 1);
        assert_eq!(quality_percent(-3.0), 1);
        assert_eq!(quality_percent(1.0), 100);
        assert_eq!(quality_percent(7.0), 100);
        assert_eq!(quality_percent(f32::NAN), 1);
    }

    #[test]
    fn capped_spec_table() {
        let s = |p, m| Spec { period_ms: p, max_side: m, jpeg_quality: 0.5 };
        assert_eq!(capped_spec(s(1000, 640)), s(1000, 640));
        assert_eq!(capped_spec(s(0, 0)), s(100, 2));
        assert_eq!(capped_spec(s(99, 1)), s(100, 2));
        assert_eq!(capped_spec(s(10_001, 2049)), s(10_000, 2048));
        assert_eq!(capped_spec(s(u32::MAX, u32::MAX)), s(10_000, FILMSTRIP_MAX_EDGE));
    }

    #[test]
    fn spec_reads_camel_case() {
        let s: Spec = serde_json::from_str(r#"{"periodMs":1000,"maxSide":640,"jpegQuality":0.6}"#).unwrap();
        assert_eq!(s, Spec { period_ms: 1000, max_side: 640, jpeg_quality: 0.6 });
    }

    #[test]
    fn capture_error_serializes_reason_and_optional_detail() {
        assert_eq!(
            serde_json::to_value(CaptureError::new(Reason::Ended, None)).unwrap(),
            serde_json::json!({ "reason": "ended" })
        );
        assert_eq!(
            serde_json::to_value(CaptureError::new(Reason::Failed, Some("busy".into()))).unwrap(),
            serde_json::json!({ "reason": "failed", "detail": "busy" })
        );
    }

    #[test]
    fn should_retry_open_table() {
        use OpenErrorKind::*;
        use OpenStage::*;
        let e = |kind, stage| OpenError { kind, stage, detail: String::new() };
        let rows = [
            // The G6 race: no information, before the dialog.
            (0, e(Failed, CreateSession), true),
            (0, e(Failed, Connect), true),
            (0, e(Unavailable, CreateSession), true),
            (0, e(Failed, SelectSources), true),
            // Once only.
            (1, e(Failed, CreateSession), false),
            // A cancel is the user's answer.
            (0, e(Cancelled, CreateSession), false),
            (0, e(Cancelled, Start), false),
            // The dialog was shown: never shown twice.
            (0, e(Failed, Start), false),
            (0, e(Failed, OpenRemote), false),
        ];
        for (attempt, err, want) in rows {
            assert_eq!(should_retry_open(attempt, &err), want, "{attempt} {err:?}");
        }
    }

    #[test]
    fn decide_step_table() {
        use Step::*;
        let rows = [
            // Before the first frame.
            (0, None, 1000, false, WaitFirst),
            (5000, None, 1000, true, Encode),
            // Inside the period: wait, pending or not (the newest is kept).
            (1500, Some(1000), 1000, false, Wait(500)),
            (1500, Some(1000), 1000, true, Wait(500)),
            (1999, Some(1000), 1000, true, Wait(1)),
            // Due: the newest pending buffer, else a repeat.
            (2000, Some(1000), 1000, true, Encode),
            (2000, Some(1000), 1000, false, Repeat),
            (9000, Some(1000), 1000, false, Repeat),
            // A burst that ended right after a frame still reaches the slot
            // at the next due time.
            (2000, Some(1000), 1000, true, Encode),
            // Overflow does not wrap.
            (u64::MAX - 1, Some(u64::MAX - 10), u64::MAX, false, Wait(1)),
        ];
        for (now, last, period, pending, want) in rows {
            assert_eq!(decide_step(now, last, period, pending), want, "{now} {last:?} {period} {pending}");
        }
    }
}
