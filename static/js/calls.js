// ---------------------------------------------------------------------------
// Lightweight WebRTC mesh call manager.
//
// Signaling (who's in the call, SDP offers/answers, ICE candidates) travels
// through plain REST endpoints backed by the database, NOT through
// Socket.IO. On shared hosting, a single app can be spread across several
// independent server processes (no shared memory between them), so
// Socket.IO's in-memory room broadcast can silently fail to connect two
// people in the same call. A database row is visible to every process
// regardless, so polling it is slightly slower to negotiate a connection
// (a second or two) but reliably works no matter how the host schedules
// requests. Once connected, audio/video itself flows directly
// peer-to-peer as normal WebRTC — only the initial handshake goes through
// the server.
// ---------------------------------------------------------------------------
const ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
  // Public TURN relay (openrelay.metered.ca) — needed because STUN alone
  // often can't establish a media path through common home/office NATs and
  // firewalls. Signaling can succeed while the actual audio/video never
  // gets through; a TURN relay fixes that by routing the media through a
  // relay server when a direct/STUN path isn't possible.
  { urls: "turn:openrelay.metered.ca:80", username: "openrelayproject", credential: "openrelayproject" },
  { urls: "turn:openrelay.metered.ca:443", username: "openrelayproject", credential: "openrelayproject" },
  { urls: "turn:openrelay.metered.ca:443?transport=tcp", username: "openrelayproject", credential: "openrelayproject" },
];

class CallManager {
  constructor() {
    this.room = null;
    this.conversationId = null;
    this.myUserId = null;
    this.localStream = null;
    this.peers = {}; // user_id -> { pc, user }
    this.videoEnabled = true;
    this.audioEnabled = true;
    this.onRemoteStream = null; // callback(userId, stream, user)
    this.onPeerLeft = null; // callback(userId)
    this.onLocalStream = null; // callback(stream)
    this.onConnectionStateChange = null; // callback(userId, state)
    this.lastSignalId = 0;
    this.heartbeatTimer = null;
    this.signalTimer = null;
  }

  async start(room, { video = true, audio = true, conversationId = null, myUserId } = {}) {
    this.room = room;
    this.conversationId = conversationId;
    this.myUserId = myUserId;
    this.videoEnabled = video;
    this.audioEnabled = audio;
    this.lastSignalId = 0;

    if (!window.isSecureContext) {
      throw new Error("Calls need HTTPS — this page must be loaded over https:// for mic/camera access");
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error("This browser doesn't support calling");
    }
    try {
      this.localStream = await navigator.mediaDevices.getUserMedia({ video, audio });
    } catch (e) {
      try {
        this.localStream = await navigator.mediaDevices.getUserMedia({ video: false, audio: true });
        this.videoEnabled = false;
      } catch (e2) {
        throw new Error(`Could not access microphone/camera: ${e2.name || e2.message || "permission denied"}`);
      }
    }
    if (this.onLocalStream) this.onLocalStream(this.localStream);

    const res = await fetch(`/api/calls/${encodeURIComponent(room)}/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversation_id: conversationId, is_video: video }),
    });
    const data = await res.json();
    (data.peers || []).forEach((u) => this._ensurePeer(u, this._shouldInitiate(u.id)));

    this.heartbeatTimer = setInterval(() => this._heartbeat(), 4000);
    this.signalTimer = setInterval(() => this._pollSignals(), 1200);
  }

  // Deterministic tie-break so only one side of a pair sends the initial
  // offer when both discover each other at the same time via heartbeat.
  _shouldInitiate(otherUserId) {
    return this.myUserId < otherUserId;
  }

  async _heartbeat() {
    try {
      const res = await fetch(`/api/calls/${encodeURIComponent(this.room)}/heartbeat`, { method: "POST" });
      if (!res.ok) return;
      const data = await res.json();
      const seen = new Set();
      (data.peers || []).forEach((u) => {
        seen.add(u.id);
        if (!this.peers[u.id]) this._ensurePeer(u, this._shouldInitiate(u.id));
      });
      Object.keys(this.peers).map(Number).forEach((uid) => {
        if (!seen.has(uid)) this._removePeer(uid);
      });
    } catch (e) { /* transient network hiccup, retry next tick */ }
  }

  async _pollSignals() {
    try {
      const res = await fetch(`/api/calls/${encodeURIComponent(this.room)}/signals?since_id=${this.lastSignalId}`);
      if (!res.ok) return;
      const sigs = await res.json();
      for (const s of sigs) {
        this.lastSignalId = Math.max(this.lastSignalId, s.id);
        await this._handleSignal(s.from_user_id, s.signal, s.from_user);
      }
    } catch (e) { /* ignore */ }
  }

  _ensurePeer(user, initiator) {
    if (this.peers[user.id]) return this.peers[user.id];
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    this.peers[user.id] = { pc, user };

    if (this.localStream) {
      this.localStream.getTracks().forEach((t) => pc.addTrack(t, this.localStream));
    }

    pc.onicecandidate = (e) => {
      if (e.candidate) this._sendSignal(user.id, e.candidate);
    };

    pc.ontrack = (e) => {
      if (this.onRemoteStream) this.onRemoteStream(user.id, e.streams[0], this.peers[user.id].user);
    };

    pc.oniceconnectionstatechange = () => {
      if (this.onConnectionStateChange) this.onConnectionStateChange(user.id, pc.iceConnectionState);
      if (pc.iceConnectionState === "failed" && pc.restartIce) {
        try { pc.restartIce(); } catch (e) { /* ignore */ }
      }
    };

    if (initiator) {
      pc.onnegotiationneeded = async () => {
        try {
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          this._sendSignal(user.id, pc.localDescription);
        } catch (e) { /* ignore */ }
      };
    }
    return this.peers[user.id];
  }

  async _handleSignal(fromUserId, signal, fromUser) {
    let entry = this.peers[fromUserId];
    if (!entry) {
      entry = this._ensurePeer(
        fromUser || { id: fromUserId, display_name: "Guest", avatar_color: "#5B7CFA", initials: "?" },
        false
      );
    }
    const pc = entry.pc;
    try {
      if (signal.type === "offer") {
        await pc.setRemoteDescription(new RTCSessionDescription(signal));
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this._sendSignal(fromUserId, pc.localDescription);
      } else if (signal.type === "answer") {
        await pc.setRemoteDescription(new RTCSessionDescription(signal));
      } else if (signal.candidate) {
        await pc.addIceCandidate(new RTCIceCandidate(signal));
      }
    } catch (e) { /* ignore malformed/late signal */ }
  }

  _sendSignal(toUserId, signal) {
    fetch(`/api/calls/${encodeURIComponent(this.room)}/signal`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to_user_id: toUserId, signal }),
    }).catch(() => {});
  }

  _removePeer(userId) {
    const entry = this.peers[userId];
    if (entry) {
      entry.pc.close();
      delete this.peers[userId];
    }
    if (this.onPeerLeft) this.onPeerLeft(userId);
  }

  toggleMic() {
    this.audioEnabled = !this.audioEnabled;
    this.localStream?.getAudioTracks().forEach((t) => (t.enabled = this.audioEnabled));
    return this.audioEnabled;
  }

  toggleCam() {
    this.videoEnabled = !this.videoEnabled;
    this.localStream?.getVideoTracks().forEach((t) => (t.enabled = this.videoEnabled));
    return this.videoEnabled;
  }

  leave() {
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    clearInterval(this.signalTimer);
    this.signalTimer = null;
    if (this.room) {
      fetch(`/api/calls/${encodeURIComponent(this.room)}/leave`, { method: "POST" }).catch(() => {});
    }
    Object.keys(this.peers).map(Number).forEach((uid) => this._removePeer(uid));
    this.localStream?.getTracks().forEach((t) => t.stop());
    this.localStream = null;
    this.room = null;
  }
}
