# Receive-video switch, and Block in both directions

**Why.** A user on a slow downlink wants to stop incoming camera video and keep the call. Block must really cut a person off, because a steward will later be able to broadcast a request to block someone, for others to honor. That broadcast is not part of this work.

## Receive-video switch

The connection menu has a "Receive video from others" checkbox. It is on at each join. Off means:

- Every sender stops sending camera video to this user alone, on WebRTC and on signals.
- Audio and screen shares continue. The room owner decided to leave shares running.
- The user sees avatars, with "video off by you" on the tile of a person whose camera is on.
- Other people see a "not receiving video" marker for this user in the connection details.

The request travels as `receiveVideo` in the conversation payload. A build without the field keeps sending. Interop with older builds is a non-goal.

### Approaches

1. **Chosen: broadcast the request, senders pause the encoding for that peer** (`RTCRtpSender` `encodings[].active`, and the filmstrip target list). There is no renegotiation, and a toggle acts at once. Both ends need the new build.
2. Each receiver renegotiates its own link to refuse video. This can work with older builds, but every toggle renegotiates every link, and signals video still needs approach 1.

### Limits

- A link that connects, or a camera that turns on, while the peer declines video can send video for up to one presence tick (2 s) before the pause applies.

## Block

Blocking a person now also closes our screen share to them. Everything they send is dropped in one place, `StreamsStore._processSignal`, except their leave notice. The blocked person is not told. To them, we stop answering.
