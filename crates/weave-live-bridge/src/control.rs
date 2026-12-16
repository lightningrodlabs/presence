//! The JSON text messages: requests from the page, replies and state events
//! from the host. `fixtures/control.json` pins them for this crate and for the
//! page's client.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use weave_live::{Error, Origin, PathKind, PublishStats, SubscriptionState, SubscriptionStats};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OriginJson {
    pub endpoint_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_url: Option<String>,
    pub direct_addrs: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub struct VideoJson {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Op {
    Hello { token: String },
    Open { room_key: String, video: VideoJson },
    Origin,
    SetAudience { endpoint_ids: Vec<String> },
    SetPublishing { audio: bool, video: bool },
    Subscribe { sub: u32, origin: OriginJson, max_height: u32 },
    SetMaxHeight { sub: u32, max_height: u32 },
    Unsubscribe { sub: u32 },
    Stats,
    SubStats { sub: u32 },
    Close,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Request {
    pub id: u64,
    #[serde(flatten)]
    pub op: Op,
}

/// Why a request failed, as the page reads it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Code {
    BadRequest,
    BadToken,
    NotOpen,
    AlreadyOpen,
    Closed,
    BadId,
    BadMedia,
    Bind,
    Publish,
    UnknownSub,
    SubInUse,
}

impl Code {
    pub fn as_str(self) -> &'static str {
        match self {
            Code::BadRequest => "bad-request",
            Code::BadToken => "bad-token",
            Code::NotOpen => "not-open",
            Code::AlreadyOpen => "already-open",
            Code::Closed => "closed",
            Code::BadId => "bad-id",
            Code::BadMedia => "bad-media",
            Code::Bind => "bind",
            Code::Publish => "publish",
            Code::UnknownSub => "unknown-sub",
            Code::SubInUse => "sub-in-use",
        }
    }
}

/// Counters that the bridge keeps for one connection.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct BridgeCounters {
    pub push_errors: u64,
    pub bad_messages: u64,
    pub media_dropped: u64,
}

/// Anything that is not a request is `BadRequest`.
pub fn parse(text: &str) -> Result<Request, Code> {
    serde_json::from_str(text).map_err(|_| Code::BadRequest)
}

pub fn ok(id: u64, value: Value) -> String {
    json!({ "id": id, "ok": value }).to_string()
}

pub fn err(id: u64, code: Code, message: &str) -> String {
    json!({ "id": id, "err": { "code": code.as_str(), "message": message } }).to_string()
}

pub fn origin_json(origin: &Origin) -> OriginJson {
    OriginJson {
        endpoint_id: origin.endpoint_id.clone(),
        relay_url: origin.relay_url.clone(),
        direct_addrs: origin.direct_addrs.iter().map(|a| a.to_string()).collect(),
    }
}

/// The direct addresses that one origin can hold. It bounds what a page can
/// make the session dial with one `subscribe`. Not a liveness threshold.
pub const MAX_DIRECT_ADDRS: usize = 8;

/// `None` if an address does not parse, or the origin holds more than `MAX_DIRECT_ADDRS`.
pub fn origin_of(json: &OriginJson) -> Option<Origin> {
    if json.direct_addrs.len() > MAX_DIRECT_ADDRS {
        return None;
    }
    Some(Origin {
        endpoint_id: json.endpoint_id.clone(),
        relay_url: json.relay_url.clone(),
        direct_addrs: json.direct_addrs.iter().map(|a| a.parse().ok()).collect::<Option<_>>()?,
    })
}

pub fn opened(endpoint_id: &str, protocol: &str, origin: &Origin) -> Value {
    json!({ "endpointId": endpoint_id, "protocol": protocol, "origin": origin_json(origin) })
}

/// An object without the members whose value is null.
fn without_nulls(value: Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(map.into_iter().filter(|(_, v)| !v.is_null()).collect()),
        other => other,
    }
}

pub fn publish_stats(stats: &PublishStats, counters: BridgeCounters) -> Value {
    without_nulls(json!({
        "videoFramesPushed": stats.video_frames_pushed,
        "audioBlocksPushed": stats.audio_blocks_pushed,
        "encoder": stats.encoder,
        "sourceFps": stats.source_fps,
        "pushErrors": counters.push_errors,
        "badMessages": counters.bad_messages,
        "mediaDropped": counters.media_dropped,
    }))
}

pub fn sub_stats(stats: &SubscriptionStats) -> Value {
    let path = match stats.path {
        PathKind::Direct => "direct",
        PathKind::Relay => "relay",
        PathKind::Unknown => "unknown",
    };
    without_nulls(json!({
        "path": path,
        "rendition": stats.rendition,
        "decoder": stats.decoder,
        "videoFrames": stats.video_frames,
        "videoFramesDropped": stats.video_frames_dropped,
        "videoFramesFailed": stats.video_frames_failed,
        "audioBlocks": stats.audio_blocks,
        "audioBlocksDropped": stats.audio_blocks_dropped,
        "playoutDelayMs": stats.playout_delay_ms,
        "rttMs": stats.rtt_ms,
    }))
}

pub fn state_event(sub: u32, state: &SubscriptionState) -> String {
    let (name, reason) = match state {
        SubscriptionState::Connecting => ("connecting", None),
        SubscriptionState::Connected => ("connected", None),
        SubscriptionState::Failed { reason } => ("failed", Some(reason)),
        SubscriptionState::Closed => ("closed", None),
    };
    without_nulls(json!({ "ev": "state", "sub": sub, "state": name, "reason": reason })).to_string()
}

pub fn code_of(error: &Error) -> Code {
    match error {
        Error::Closed => Code::Closed,
        Error::FrameSize { .. } | Error::AudioBlockSize { .. } => Code::BadMedia,
        Error::Bind(_) => Code::Bind,
        Error::Publish(_) => Code::Publish,
        Error::BadId(_) => Code::BadId,
        Error::BadConfig(_) => Code::BadRequest,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(section: &str, name: &str) -> Value {
        let all: Value = serde_json::from_str(include_str!("../fixtures/control.json")).unwrap();
        all[section]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == name)
            .unwrap_or_else(|| panic!("no {section} case {name}"))["json"]
            .clone()
    }

    fn origin_json_case() -> OriginJson {
        OriginJson {
            endpoint_id: "aa".into(),
            relay_url: Some("https://relay.example./".into()),
            direct_addrs: vec!["192.168.1.2:4433".into()],
        }
    }

    fn origin_case() -> Origin {
        Origin {
            endpoint_id: "aa".into(),
            relay_url: Some("https://relay.example./".into()),
            direct_addrs: vec!["192.168.1.2:4433".parse().unwrap()],
        }
    }

    #[test]
    fn each_fixture_request_parses() {
        let table = vec![
            ("hello", 1, Op::Hello { token: "t0".into() }),
            ("open", 2, Op::Open { room_key: "room".into(), video: VideoJson { width: 640, height: 360, fps: 15 } }),
            ("origin", 3, Op::Origin),
            ("setAudience", 4, Op::SetAudience { endpoint_ids: vec!["aa".into(), "bb".into()] }),
            ("setPublishing", 5, Op::SetPublishing { audio: true, video: false }),
            ("subscribe", 6, Op::Subscribe { sub: 1, origin: origin_json_case(), max_height: 360 }),
            ("setMaxHeight", 7, Op::SetMaxHeight { sub: 1, max_height: 180 }),
            ("unsubscribe", 8, Op::Unsubscribe { sub: 1 }),
            ("stats", 9, Op::Stats),
            ("subStats", 10, Op::SubStats { sub: 1 }),
            ("close", 11, Op::Close),
        ];
        let all: Value = serde_json::from_str(include_str!("../fixtures/control.json")).unwrap();
        assert_eq!(all["requests"].as_array().unwrap().len(), table.len(), "a row for every fixture request");
        for (name, id, op) in table {
            assert_eq!(parse(&fixture("requests", name).to_string()), Ok(Request { id, op }), "{name}");
        }
    }

    #[test]
    fn what_is_not_a_request_is_a_bad_request() {
        for text in [
            "not json",
            "[]",
            r#"{"op":"stats"}"#,
            r#"{"id":1}"#,
            r#"{"id":1,"op":"dance"}"#,
            r#"{"id":1,"op":"open","roomKey":"r"}"#,
            r#"{"id":"1","op":"stats"}"#,
            r#"{"id":1,"op":"subscribe","sub":-1,"origin":{"endpointId":"a","directAddrs":[]},"maxHeight":1}"#,
        ] {
            assert_eq!(parse(text), Err(Code::BadRequest), "{text}");
        }
    }

    #[test]
    fn replies_and_events_are_exactly_the_fixture() {
        let v = |text: String| serde_json::from_str::<Value>(&text).unwrap();
        assert_eq!(v(ok(2, opened("aa", "p1", &origin_case()))), fixture("replies", "opened"));
        let bare = Origin { endpoint_id: "aa".into(), relay_url: None, direct_addrs: vec![] };
        assert_eq!(v(ok(3, serde_json::to_value(origin_json(&bare)).unwrap())), fixture("replies", "origin without a relay"));
        assert_eq!(v(ok(4, json!({}))), fixture("replies", "empty"));
        assert_eq!(v(err(4, Code::BadId, "not an endpoint id: garbage")), fixture("replies", "error"));
        let sent = PublishStats {
            video_frames_pushed: 30,
            audio_blocks_pushed: 100,
            encoder: Some("openh264".into()),
            source_fps: Some(15.0),
        };
        let counters = BridgeCounters { push_errors: 1, bad_messages: 2, media_dropped: 3 };
        assert_eq!(v(ok(9, publish_stats(&sent, counters))), fixture("replies", "stats"));
        let got = SubscriptionStats {
            path: PathKind::Direct,
            rendition: Some("180p".into()),
            decoder: Some("openh264".into()),
            video_frames: 30,
            video_frames_dropped: 1,
            video_frames_failed: 0,
            audio_blocks: 100,
            audio_blocks_dropped: 2,
            playout_delay_ms: Some(80.5),
            rtt_ms: Some(12.5),
        };
        assert_eq!(v(ok(10, sub_stats(&got))), fixture("replies", "subStats"));

        let failed = SubscriptionState::Failed { reason: "the broadcast ended".into() };
        for (name, state) in [
            ("connecting", SubscriptionState::Connecting),
            ("connected", SubscriptionState::Connected),
            ("failed", failed),
            ("closed", SubscriptionState::Closed),
        ] {
            assert_eq!(v(state_event(3, &state)), fixture("events", name), "{name}");
        }
    }

    #[test]
    fn an_origin_goes_to_json_and_back() {
        assert_eq!(origin_json(&origin_case()), origin_json_case());
        assert_eq!(origin_of(&origin_json_case()), Some(origin_case()));
        let bad = OriginJson { direct_addrs: vec!["nowhere".into()], ..origin_json_case() };
        assert_eq!(origin_of(&bad), None);
    }

    #[test]
    fn an_origin_with_too_many_addresses_is_refused() {
        let addrs = |n: usize| (0..n).map(|i| format!("192.168.1.2:{}", 4000 + i)).collect::<Vec<_>>();
        let with = |n| OriginJson { direct_addrs: addrs(n), ..origin_json_case() };
        assert!(origin_of(&with(MAX_DIRECT_ADDRS)).is_some());
        assert_eq!(origin_of(&with(MAX_DIRECT_ADDRS + 1)), None);
    }

    #[test]
    fn every_error_and_code_has_its_text() {
        let table = [
            (Error::Closed, Code::Closed, "closed"),
            (Error::FrameSize { expected: (1, 1), got: (2, 2) }, Code::BadMedia, "bad-media"),
            (Error::AudioBlockSize { got: 1 }, Code::BadMedia, "bad-media"),
            (Error::Bind("x".into()), Code::Bind, "bind"),
            (Error::Publish("x".into()), Code::Publish, "publish"),
            (Error::BadId("x".into()), Code::BadId, "bad-id"),
            (Error::BadConfig("x".into()), Code::BadRequest, "bad-request"),
        ];
        for (error, code, text) in table {
            assert_eq!(code_of(&error), code);
            assert_eq!(code.as_str(), text);
        }
        for (code, text) in [
            (Code::BadRequest, "bad-request"),
            (Code::BadToken, "bad-token"),
            (Code::NotOpen, "not-open"),
            (Code::AlreadyOpen, "already-open"),
            (Code::UnknownSub, "unknown-sub"),
            (Code::SubInUse, "sub-in-use"),
        ] {
            assert_eq!(code.as_str(), text);
        }
    }
}
