//! Whose turn it is in a channel with slow mode (`relay.slow_mode_posts`):
//! the last message each person was let through with. Who has to wait at all
//! is `nostr::post_rules::slow_mode`.

use sqlx::PgPool;

use crate::nostr::post_rules::SlowMode;

/// Take the author's turn in each of these channels for this event. `None`:
/// it is their turn everywhere, and now it is taken. Otherwise the unix second
/// from which they may post again, and no turn is taken.
///
/// Atomic: of two messages sent at once over two connections, one gets the
/// turn. No turn is needed for an event that is stored already (a client
/// repeating itself) or to edit a message of their own, and the event that
/// took the turn may come again (it was let through, but storing it failed).
/// Timed by the database, so relays sharing it agree.
pub async fn claim(
    pool: &PgPool,
    event_id: &str,
    pubkey: &str,
    edits: Option<&str>,
    slowed: &[SlowMode],
) -> anyhow::Result<Option<i64>> {
    let mut tx = pool.begin().await?;
    for SlowMode { channel, seconds } in slowed {
        let turn: Option<(bool, i64)> = sqlx::query_as(
            "INSERT INTO relay.slow_mode_posts AS s (channel_id, pubkey, event_id, posted_at) \
             SELECT $1::text, $2::text, $3::text, now() \
              WHERE NOT EXISTS (SELECT 1 FROM relay.events e \
                                 WHERE e.id = $3 OR (e.id = $4 AND e.pubkey = $2 AND e.kind = 9)) \
             ON CONFLICT (channel_id, pubkey) DO UPDATE SET \
                event_id = CASE WHEN s.posted_at <= now() - make_interval(secs => $5) \
                                THEN excluded.event_id ELSE s.event_id END, \
                posted_at = CASE WHEN s.posted_at <= now() - make_interval(secs => $5) \
                                 THEN excluded.posted_at ELSE s.posted_at END \
             RETURNING s.event_id = $3, CEIL(EXTRACT(EPOCH FROM s.posted_at) + $5)::bigint",
        )
        .bind(channel)
        .bind(pubkey)
        .bind(event_id)
        .bind(edits)
        .bind(*seconds as f64)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some((false, until)) = turn {
            tx.rollback().await?;
            return Ok(Some(until));
        }
    }
    tx.commit().await?;
    Ok(None)
}

/// Forget the turns no channel can still be waiting for: the longest slow mode
/// the backend lets a channel have is six hours.
pub async fn prune(pool: &PgPool) -> anyhow::Result<u64> {
    let r = sqlx::query("DELETE FROM relay.slow_mode_posts WHERE posted_at < now() - interval '1 day'")
        .execute(pool)
        .await?;
    Ok(r.rows_affected())
}
