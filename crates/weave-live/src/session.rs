//! One session: one iroh endpoint and one iroh-live node, for one room visit.
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

use iroh::{
    address_lookup::memory::MemoryLookup, endpoint::Builder, protocol::Router, Endpoint, RelayMode,
    RelayUrl,
};
use iroh_live::{layout::LiveLayout, EndpointConfig, Node};

use crate::{broadcast_name, endpoint_plan, Error, Origin, SessionConfig};

/// A session. Cheap to clone: the clones are one session.
#[derive(Clone)]
pub struct Session {
    inner: Arc<Inner>,
}

struct Inner {
    config: SessionConfig,
    endpoint: Endpoint,
    node: Node,
    router: Router,
    lookup: MemoryLookup,
    layout: LiveLayout,
    name: String,
    closed: AtomicBool,
}

impl Session {
    /// Binds a new endpoint with a new key. Nothing is published yet.
    pub async fn open(config: SessionConfig) -> Result<Session, Error> {
        let plan = endpoint_plan(config.relay_url.as_deref());
        let bind = |e: &dyn std::fmt::Display| Error::Bind(e.to_string());
        let lookup = MemoryLookup::new();
        let mut builder = EndpointConfig::default()
            .apply(Builder::empty())
            .clear_address_lookup()
            .address_lookup(lookup.clone());
        builder = match &plan.relay {
            Some(url) => {
                let url: RelayUrl = url.parse().map_err(|e| bind(&e))?;
                builder.relay_mode(RelayMode::custom([url]))
            }
            None => builder.relay_mode(RelayMode::Disabled),
        };
        let endpoint = builder.bind().await.map_err(|e| bind(&e))?;
        let layout = LiveLayout::default();
        let node = Node::new(endpoint.clone(), layout.config());
        let router = node.mount(Router::builder(endpoint.clone())).spawn();
        let name = broadcast_name(&config.room_key);
        Ok(Session {
            inner: Arc::new(Inner {
                config,
                endpoint,
                node,
                router,
                lookup,
                layout,
                name,
                closed: AtomicBool::new(false),
            }),
        })
    }

    /// This session's iroh endpoint id, as 64 hex characters.
    pub fn endpoint_id(&self) -> String {
        self.inner.endpoint.id().to_string()
    }

    /// This session as other seats address it.
    pub fn origin(&self) -> Origin {
        Origin {
            endpoint_id: self.endpoint_id(),
            relay_url: self.inner.config.relay_url.clone(),
            direct_addrs: self.inner.endpoint.addr().ip_addrs().copied().collect(),
        }
    }

    /// Ends the session. Every later call returns [`Error::Closed`].
    pub async fn close(&self) {
        if self.inner.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        self.inner.node.shutdown().await;
        let _ = self.inner.router.shutdown().await;
        self.inner.endpoint.close().await;
    }
}
