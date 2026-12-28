//! Where the answer to a client frame goes. The handler writes frames to an
//! [`Outbox`] as it produces them instead of returning them all, so a REQ over
//! thousands of events never sits in memory as a whole: the connection's
//! outbox is its socket, and a full socket holds the handler back.

use std::future::Future;

/// The peer cannot be written to any more (it closed, or it stopped reading
/// for longer than the send timeout). Whoever gets this stops producing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PeerGone;

pub trait Outbox: Send {
    fn send(&mut self, frame: String) -> impl Future<Output = Result<(), PeerGone>> + Send;
}

/// Collects the frames, for callers with no socket (tests, tools).
impl Outbox for Vec<String> {
    async fn send(&mut self, frame: String) -> Result<(), PeerGone> {
        self.push(frame);
        Ok(())
    }
}
