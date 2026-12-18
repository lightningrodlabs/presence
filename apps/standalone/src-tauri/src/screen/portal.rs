//! The xdg-desktop-portal ScreenCast flow (spec 5.1), from the G6 spike
//! (`spikes/screen-capture-g6/src/main.rs`): `CreateSession`,
//! `SelectSources` (monitor or window, one, cursor embedded where the
//! portal has it, not persisted), `Start` (the dialog) and
//! `OpenPipeWireRemote`. Nothing here logs a source name or window title.

use std::os::fd::OwnedFd;
use std::sync::Arc;
use std::time::Duration;

use ashpd::desktop::screencast::{CursorMode, Screencast, SelectSourcesOptions, SourceType};
use ashpd::desktop::{PersistMode, ResponseError, Session};
use ashpd::zbus;
use ashpd::{PortalError, WindowIdentifier};
use serde::Serialize;

use super::policy::{should_retry_open, OpenError, OpenErrorKind, OpenStage};

/// Bounds the availability probe's D-Bus round trip. NOT liveness.
const PROBE_TIMEOUT_MS: u64 = 3000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SourceKind {
    Monitor,
    Window,
}

/// An open portal session with its one stream. Dropping it closes the
/// portal session (asynchronously).
pub struct PortalSession {
    session: Option<Arc<Session<Screencast>>>,
    pub fd: Option<OwnedFd>,
    pub node: u32,
    pub source_kind: SourceKind,
}

impl PortalSession {
    /// The portal session, for watching its `Closed` signal.
    pub fn session(&self) -> Option<Arc<Session<Screencast>>> {
        self.session.clone()
    }
}

impl Drop for PortalSession {
    fn drop(&mut self) {
        if let Some(s) = self.session.take() {
            tauri::async_runtime::spawn(async move {
                let _ = s.close().await;
            });
        }
    }
}

/// How a portal failure reads to the page: a user cancel, no portal or no
/// ScreenCast backend, or anything else.
pub fn open_error_from_portal(e: &ashpd::Error) -> OpenErrorKind {
    match e {
        ashpd::Error::Response(ResponseError::Cancelled) => OpenErrorKind::Cancelled,
        ashpd::Error::Portal(PortalError::Cancelled(_)) => OpenErrorKind::Cancelled,
        ashpd::Error::PortalNotFound(_) => OpenErrorKind::Unavailable,
        ashpd::Error::Zbus(z) => match z {
            zbus::Error::InterfaceNotFound | zbus::Error::Address(_) | zbus::Error::Connection(..) => {
                OpenErrorKind::Unavailable
            }
            zbus::Error::FDO(f) => match **f {
                zbus::fdo::Error::ServiceUnknown(_)
                | zbus::fdo::Error::NameHasNoOwner(_)
                | zbus::fdo::Error::UnknownInterface(_)
                | zbus::fdo::Error::UnknownMethod(_)
                | zbus::fdo::Error::UnknownObject(_) => OpenErrorKind::Unavailable,
                _ => OpenErrorKind::Failed,
            },
            zbus::Error::MethodError(name, _, _) => match name.as_str() {
                "org.freedesktop.DBus.Error.ServiceUnknown"
                | "org.freedesktop.DBus.Error.NameHasNoOwner"
                | "org.freedesktop.DBus.Error.UnknownInterface"
                | "org.freedesktop.DBus.Error.UnknownMethod"
                | "org.freedesktop.DBus.Error.UnknownObject" => OpenErrorKind::Unavailable,
                _ => OpenErrorKind::Failed,
            },
            _ => OpenErrorKind::Failed,
        },
        _ => OpenErrorKind::Failed,
    }
}

fn at(stage: OpenStage) -> impl Fn(ashpd::Error) -> OpenError {
    move |e| OpenError { kind: open_error_from_portal(&e), stage, detail: e.to_string() }
}

/// Whether the portal answers for ScreenCast (the frontend has the interface).
/// Asked once per space visit, at host connect, which is when the backend is
/// most likely idle, so it takes the open's retry ([`probe_screencast`]).
/// Waits at most `2 * PROBE_TIMEOUT_MS` (6 s).
pub async fn has_screencast() -> bool {
    probe_screencast(|| async {
        match tokio::time::timeout(Duration::from_millis(PROBE_TIMEOUT_MS), Screencast::new()).await {
            Ok(Ok(_)) => Ok(()),
            Ok(Err(e)) => Err(at(OpenStage::Connect)(e)),
            Err(_) => Err(OpenError {
                kind: OpenErrorKind::Failed,
                stage: OpenStage::Connect,
                detail: "the portal did not answer".into(),
            }),
        }
    })
    .await
}

/// Runs `attempt` until it succeeds or [`should_retry_open`] says stop:
/// the same once-more rule as the portal flow, so an idle backend's first
/// failure does not read as `unavailable`.
pub async fn probe_screencast<F, Fut>(mut attempt: F) -> bool
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<(), OpenError>>,
{
    let mut n = 0;
    loop {
        match attempt().await {
            Ok(()) => return true,
            Err(e) if should_retry_open(n, &e) => {
                log::info!("screen capture: portal probe attempt {n} failed, retrying");
                n += 1;
            }
            Err(_) => return false,
        }
    }
}

/// Runs the portal flow, once more if the first attempt failed the way an
/// idle backend's first call does ([`should_retry_open`]).
pub async fn open(parent: Option<&WindowIdentifier>) -> Result<PortalSession, OpenError> {
    let mut attempt = 0;
    loop {
        match open_once(parent).await {
            Ok(s) => return Ok(s),
            Err(e) if should_retry_open(attempt, &e) => {
                log::info!("screen capture: portal attempt {attempt} failed at {:?}, retrying", e.stage);
                attempt += 1;
            }
            Err(e) => return Err(e),
        }
    }
}

async fn open_once(parent: Option<&WindowIdentifier>) -> Result<PortalSession, OpenError> {
    let proxy = Screencast::new().await.map_err(at(OpenStage::Connect))?;
    let session = proxy.create_session(Default::default()).await.map_err(at(OpenStage::CreateSession))?;
    // From here an error closes the session (PortalSession's Drop).
    let mut out = PortalSession {
        session: Some(Arc::new(session)),
        fd: None,
        node: 0,
        source_kind: SourceKind::Monitor,
    };
    let session = out.session.clone().expect("set above");
    // Spec 5.1: the pointer where the portal can embed it, hidden otherwise.
    let cursor = proxy.available_cursor_modes().await.unwrap_or_default();
    let cursor_mode = if cursor.contains(CursorMode::EMBEDDED) { CursorMode::EMBEDDED } else { CursorMode::HIDDEN };
    proxy
        .select_sources(
            &session,
            SelectSourcesOptions::default()
                .set_cursor_mode(cursor_mode)
                .set_sources(SourceType::MONITOR | SourceType::WINDOW)
                .set_multiple(false)
                .set_persist_mode(PersistMode::DoNot),
        )
        .await
        .and_then(|r| r.response())
        .map_err(at(OpenStage::SelectSources))?;
    let streams = proxy
        .start(&session, parent, Default::default())
        .await
        .and_then(|r| r.response())
        .map_err(at(OpenStage::Start))?;
    let stream = streams.streams().first().ok_or_else(|| OpenError {
        kind: OpenErrorKind::Failed,
        stage: OpenStage::Start,
        detail: "the portal returned no stream".into(),
    })?;
    out.node = stream.pipe_wire_node_id();
    out.source_kind = match stream.source_type() {
        Some(t) if t.contains(SourceType::WINDOW) => SourceKind::Window,
        _ => SourceKind::Monitor,
    };
    out.fd = Some(
        proxy
            .open_pipe_wire_remote(&session, Default::default())
            .await
            .map_err(at(OpenStage::OpenRemote))?,
    );
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_error_from_portal_table() {
        use OpenErrorKind::*;
        let fdo = |e: zbus::fdo::Error| ashpd::Error::Zbus(zbus::Error::FDO(Box::new(e)));
        let rows = [
            (ashpd::Error::Response(ResponseError::Cancelled), Cancelled),
            (ashpd::Error::Portal(PortalError::Cancelled("x".into())), Cancelled),
            // The idle-backend race: a response with no information.
            (ashpd::Error::Response(ResponseError::Other), Failed),
            (
                ashpd::Error::PortalNotFound(zbus::names::OwnedInterfaceName::try_from("org.freedesktop.portal.ScreenCast").unwrap()),
                Unavailable,
            ),
            (fdo(zbus::fdo::Error::ServiceUnknown("x".into())), Unavailable),
            (fdo(zbus::fdo::Error::UnknownInterface("x".into())), Unavailable),
            (fdo(zbus::fdo::Error::UnknownMethod("x".into())), Unavailable),
            (ashpd::Error::Zbus(zbus::Error::InterfaceNotFound), Unavailable),
            (ashpd::Error::Zbus(zbus::Error::Address("no bus".into())), Unavailable),
            (fdo(zbus::fdo::Error::AccessDenied("x".into())), Failed),
            (ashpd::Error::Portal(PortalError::Failed("x".into())), Failed),
            (ashpd::Error::NoResponse, Failed),
        ];
        for (e, want) in rows {
            assert_eq!(open_error_from_portal(&e), want, "{e}");
        }
    }

    fn probe_err() -> OpenError {
        OpenError { kind: OpenErrorKind::Failed, stage: OpenStage::Connect, detail: String::new() }
    }

    #[tokio::test]
    async fn the_probe_retries_an_idle_backends_first_failure_once() {
        let calls = std::cell::Cell::new(0);
        let ok_second = probe_screencast(|| {
            calls.set(calls.get() + 1);
            let n = calls.get();
            async move { if n == 1 { Err(probe_err()) } else { Ok(()) } }
        })
        .await;
        assert!(ok_second, "a first failure is retried");
        assert_eq!(calls.get(), 2);

        calls.set(0);
        let never = probe_screencast(|| {
            calls.set(calls.get() + 1);
            async { Err(probe_err()) }
        })
        .await;
        assert!(!never);
        assert_eq!(calls.get(), 2, "once more, not more");

        calls.set(0);
        let first = probe_screencast(|| {
            calls.set(calls.get() + 1);
            async { Ok(()) }
        })
        .await;
        assert!(first);
        assert_eq!(calls.get(), 1);
    }
}
