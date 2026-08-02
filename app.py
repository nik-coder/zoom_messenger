import os
import uuid
import json
from datetime import datetime, timedelta

from flask import Flask, render_template, request, jsonify, redirect, url_for, send_from_directory
from flask_login import (LoginManager, login_user, logout_user, login_required,
                          current_user, UserMixin)
from flask_socketio import SocketIO, join_room, leave_room, emit
from werkzeug.utils import secure_filename
from sqlalchemy import event, func
from sqlalchemy.engine import Engine
from sqlalchemy.orm import joinedload

from models import (db, User, Conversation, ConversationMember, Message, Meeting, MeetingParticipant,
                     CallPresence, CallSignal, PushSubscription)

try:
    from pywebpush import webpush, WebPushException
    PUSH_AVAILABLE = True
except ImportError:
    PUSH_AVAILABLE = False

BASE_DIR = os.path.abspath(os.path.dirname(__file__))
# DATA_DIR can point at a persistent disk mount (e.g. Render's /var/data) so
# the database and uploads survive restarts/redeploys on hosts with an
# ephemeral filesystem. Defaults to living alongside the code, which is what
# you want on cPanel/traditional hosting where the app directory is already
# persistent.
DATA_DIR = os.environ.get("DATA_DIR", BASE_DIR)
UPLOAD_DIR = os.environ.get("UPLOAD_DIR", os.path.join(DATA_DIR, "uploads"))
DB_PATH = os.environ.get("DB_PATH", os.path.join(DATA_DIR, "messenger.db"))
os.makedirs(UPLOAD_DIR, exist_ok=True)

app = Flask(__name__)
app.config["SECRET_KEY"] = os.environ.get("SECRET_KEY", "dev-secret-change-me")
app.config["SQLALCHEMY_DATABASE_URI"] = "sqlite:///" + DB_PATH
app.config["SQLALCHEMY_TRACK_MODIFICATIONS"] = False
app.config["MAX_CONTENT_LENGTH"] = 60 * 1024 * 1024  # 60 MB uploads


@event.listens_for(Engine, "connect")
def _set_sqlite_pragmas(dbapi_connection, connection_record):
    """This host runs the app as several separate processes (common on
    shared/Passenger hosting), all reading and writing the same SQLite file
    at once — the frequent polling this app relies on for reliability makes
    that worse. SQLite's default journal mode serializes writers and can
    make concurrent requests wait or fail ("database is locked"), which
    shows up as slowness and intermittent failures (like a call peer
    sometimes not appearing). WAL mode lets reads and writes happen
    concurrently instead of blocking each other, and busy_timeout makes any
    remaining brief lock wait instead of erroring out immediately.
    """
    cursor = dbapi_connection.cursor()
    cursor.execute("PRAGMA journal_mode=WAL")
    cursor.execute("PRAGMA synchronous=NORMAL")
    cursor.execute("PRAGMA busy_timeout=8000")
    cursor.close()


VAPID_PRIVATE_KEY = os.environ.get("VAPID_PRIVATE_KEY")
VAPID_PUBLIC_KEY = os.environ.get("VAPID_PUBLIC_KEY")
VAPID_CLAIMS_EMAIL = os.environ.get("VAPID_CLAIMS_EMAIL", "mailto:admin@example.com")

db.init_app(app)

login_manager = LoginManager(app)
login_manager.login_view = "login"

# Use eventlet when it's installed (proper WebSocket support — real instant
# push instead of the polling fallback, great on a normal single-process host
# like Render) and fall back to plain threading when it isn't (e.g. a cPanel
# venv that never had eventlet added) so the same codebase runs correctly on
# either without any manual switch.
try:
    import eventlet  # noqa: F401
    ASYNC_MODE = "eventlet"
except ImportError:
    ASYNC_MODE = "threading"

socketio = SocketIO(app, async_mode=ASYNC_MODE, cors_allowed_origins="*", max_http_buffer_size=60 * 1024 * 1024)

ONLINE_USERS = {}  # user_id -> set of socket ids
AVATAR_COLORS = ["#6C5CE7", "#00B4D8", "#FF6B6B", "#2EC4B6", "#F4A261", "#9B5DE5", "#00C49A", "#FF9F1C"]


@login_manager.user_loader
def load_user(user_id):
    return User.query.get(int(user_id))


# ----------------------------------------------------------------------------
# Auth
# ----------------------------------------------------------------------------
@app.route("/register", methods=["GET", "POST"])
def register():
    if current_user.is_authenticated:
        return redirect(url_for("index"))
    if request.method == "POST":
        data = request.form
        username = data.get("username", "").strip().lower()
        display_name = data.get("display_name", "").strip() or username
        password = data.get("password", "")
        if not username or not password:
            return render_template("register.html", error="Username and password are required.")
        if User.query.filter_by(username=username).first():
            return render_template("register.html", error="That username is already taken.")
        user = User(username=username, display_name=display_name,
                    avatar_color=AVATAR_COLORS[User.query.count() % len(AVATAR_COLORS)])
        user.set_password(password)
        db.session.add(user)
        db.session.commit()
        login_user(user)
        return redirect(url_for("index"))
    return render_template("register.html")


@app.route("/login", methods=["GET", "POST"])
def login():
    if current_user.is_authenticated:
        return redirect(url_for("index"))
    if request.method == "POST":
        username = request.form.get("username", "").strip().lower()
        password = request.form.get("password", "")
        user = User.query.filter_by(username=username).first()
        if user and user.check_password(password):
            login_user(user)
            return redirect(url_for("index"))
        return render_template("login.html", error="Invalid username or password.")
    return render_template("login.html")


@app.route("/logout")
@login_required
def logout():
    logout_user()
    return redirect(url_for("login"))


# ----------------------------------------------------------------------------
# Pages
# ----------------------------------------------------------------------------
@app.route("/")
@login_required
def index():
    return render_template("app.html", user=current_user)


@app.route("/uploads/<path:filename>")
@login_required
def uploaded_file(filename):
    return send_from_directory(UPLOAD_DIR, filename)


@app.route("/sw.js")
def service_worker():
    # Served from the root path (not /static/sw.js) so its default scope is
    # the whole site — needed so push notifications work regardless of which
    # page the user last had open.
    resp = send_from_directory(app.static_folder, "sw.js", mimetype="application/javascript")
    resp.headers["Service-Worker-Allowed"] = "/"
    return resp


# ----------------------------------------------------------------------------
# API: users & conversations
# ----------------------------------------------------------------------------
@app.route("/api/users")
@login_required
def api_users():
    users = User.query.filter(User.id != current_user.id).all()
    return jsonify([u.to_dict() for u in users])


@app.route("/api/conversations")
@login_required
def api_conversations():
    memberships = ConversationMember.query.filter_by(user_id=current_user.id).all()
    conv_ids = [m.conversation_id for m in memberships]

    # One query for the latest top-level message per conversation, instead of
    # a separate query per conversation — this endpoint gets polled every
    # ~10s by every connected user, so the per-request query count matters.
    last_messages = {}
    if conv_ids:
        latest_ids_subq = (
            db.session.query(Message.conversation_id, func.max(Message.id).label("max_id"))
            .filter(Message.conversation_id.in_(conv_ids), Message.parent_id.is_(None))
            .group_by(Message.conversation_id)
            .subquery()
        )
        latest_msgs = (
            Message.query.options(joinedload(Message.sender))
            .join(latest_ids_subq, Message.id == latest_ids_subq.c.max_id)
            .all()
        )
        last_messages = {m.conversation_id: m for m in latest_msgs}

    convs = []
    for m in memberships:
        c = m.conversation
        d = c.to_dict(current_user.id)
        last = last_messages.get(c.id)
        d["last_message"] = last.to_dict(reply_count=0) if last else None
        convs.append(d)
    return jsonify(convs)


@app.route("/api/conversations/channels/public")
@login_required
def api_public_channels():
    channels = Conversation.query.filter_by(type="channel", is_private=False).all()
    my_ids = {m.conversation_id for m in ConversationMember.query.filter_by(user_id=current_user.id)}
    return jsonify([c.to_dict() | {"joined": c.id in my_ids} for c in channels])


@app.route("/api/conversations", methods=["POST"])
@login_required
def api_create_conversation():
    data = request.get_json(force=True)
    conv_type = data.get("type")
    member_ids = set(data.get("member_ids", []))
    member_ids.add(current_user.id)

    if conv_type == "dm":
        other_id = next(iter(member_ids - {current_user.id}), None)
        if other_id is None:
            return jsonify({"error": "Pick someone to message"}), 400
        # reuse existing dm if present
        existing = None
        for m in ConversationMember.query.filter_by(user_id=current_user.id):
            if m.conversation.type == "dm":
                ids = {mm.user_id for mm in m.conversation.members}
                if ids == {current_user.id, other_id}:
                    existing = m.conversation
                    break
        if existing:
            return jsonify(existing.to_dict(current_user.id))
        conv = Conversation(type="dm", created_by=current_user.id)
        db.session.add(conv)
        db.session.flush()
        for uid in member_ids:
            db.session.add(ConversationMember(conversation_id=conv.id, user_id=uid))
        db.session.commit()
        return jsonify(conv.to_dict(current_user.id))

    elif conv_type == "group":
        name = data.get("name", "New group").strip() or "New group"
        conv = Conversation(type="group", name=name, created_by=current_user.id)
        db.session.add(conv)
        db.session.flush()
        for uid in member_ids:
            db.session.add(ConversationMember(conversation_id=conv.id, user_id=uid,
                                               role="owner" if uid == current_user.id else "member"))
        db.session.commit()
        return jsonify(conv.to_dict(current_user.id))

    elif conv_type == "channel":
        name = data.get("name", "new-channel").strip().replace(" ", "-").lower() or "new-channel"
        is_private = bool(data.get("is_private", False))
        conv = Conversation(type="channel", name=name, description=data.get("description", ""),
                             is_private=is_private, created_by=current_user.id)
        db.session.add(conv)
        db.session.flush()
        db.session.add(ConversationMember(conversation_id=conv.id, user_id=current_user.id, role="owner"))
        for uid in member_ids:
            if uid != current_user.id:
                db.session.add(ConversationMember(conversation_id=conv.id, user_id=uid))
        db.session.commit()
        return jsonify(conv.to_dict(current_user.id))

    return jsonify({"error": "Unknown conversation type"}), 400


@app.route("/api/conversations/<int:conv_id>/members", methods=["POST"])
@login_required
def api_add_members(conv_id):
    conv = Conversation.query.get_or_404(conv_id)
    if conv.type == "dm":
        return jsonify({"error": "Cannot add people to a direct message. Start a group instead."}), 400
    requester = ConversationMember.query.filter_by(conversation_id=conv_id, user_id=current_user.id).first()
    if not requester:
        return jsonify({"error": "Not a member"}), 403
    member_ids = request.get_json(force=True).get("member_ids", [])
    existing_ids = {m.user_id for m in conv.members}
    added = []
    for uid in member_ids:
        if uid not in existing_ids:
            db.session.add(ConversationMember(conversation_id=conv_id, user_id=uid))
            added.append(uid)
    db.session.commit()
    for uid in added:
        socketio.emit("conversation_updated", {"conversation_id": conv_id}, room=f"user_{uid}")
    socketio.emit("conversation_updated", {"conversation_id": conv_id}, room=f"conv_{conv_id}")
    return jsonify(conv.to_dict(current_user.id))


@app.route("/api/conversations/<int:conv_id>", methods=["DELETE"])
@login_required
def api_delete_conversation(conv_id):
    conv = Conversation.query.get_or_404(conv_id)
    if conv.type == "dm":
        return jsonify({"error": "Direct messages can't be deleted here."}), 400
    is_owner = conv.created_by == current_user.id
    if not is_owner:
        member = ConversationMember.query.filter_by(conversation_id=conv_id, user_id=current_user.id).first()
        is_owner = bool(member and member.role == "owner")
    if not is_owner:
        return jsonify({"error": "Only the owner can delete this."}), 403
    member_ids = [m.user_id for m in conv.members]
    db.session.delete(conv)
    db.session.commit()
    for uid in member_ids:
        socketio.emit("conversation_deleted", {"conversation_id": conv_id}, room=f"user_{uid}")
    return jsonify({"ok": True})


@app.route("/api/conversations/<int:conv_id>/join", methods=["POST"])
@login_required
def api_join_channel(conv_id):
    conv = Conversation.query.get_or_404(conv_id)
    if conv.type != "channel" or conv.is_private:
        return jsonify({"error": "Cannot join this conversation"}), 403
    existing = ConversationMember.query.filter_by(conversation_id=conv_id, user_id=current_user.id).first()
    if not existing:
        db.session.add(ConversationMember(conversation_id=conv_id, user_id=current_user.id))
        db.session.commit()
    return jsonify(conv.to_dict(current_user.id))


@app.route("/api/conversations/<int:conv_id>/messages")
@login_required
def api_messages(conv_id):
    member = ConversationMember.query.filter_by(conversation_id=conv_id, user_id=current_user.id).first()
    if not member:
        return jsonify({"error": "Not a member"}), 403
    parent_id = request.args.get("parent_id", type=int)
    q = Message.query.filter_by(conversation_id=conv_id).options(joinedload(Message.sender))
    if parent_id:
        q = q.filter_by(parent_id=parent_id)
    else:
        q = q.filter(Message.parent_id.is_(None))
    msgs = q.order_by(Message.created_at.asc()).limit(500).all()

    # This endpoint is polled every few seconds by every open conversation.
    # Getting reply counts for up to 500 messages used to mean up to 500
    # separate COUNT queries; this does it in exactly one.
    reply_counts = {}
    msg_ids = [m.id for m in msgs]
    if msg_ids:
        rows = (db.session.query(Message.parent_id, func.count(Message.id))
                .filter(Message.parent_id.in_(msg_ids))
                .group_by(Message.parent_id).all())
        reply_counts = dict(rows)

    return jsonify([m.to_dict(reply_count=reply_counts.get(m.id, 0)) for m in msgs])


@app.route("/api/conversations/<int:conv_id>/messages", methods=["POST"])
@login_required
def api_send_message(conv_id):
    member = ConversationMember.query.filter_by(conversation_id=conv_id, user_id=current_user.id).first()
    if not member:
        return jsonify({"error": "Not a member"}), 403
    data = request.get_json(force=True)
    msg = Message(
        conversation_id=conv_id,
        sender_id=current_user.id,
        content=(data.get("content") or "").strip(),
        parent_id=data.get("parent_id"),
        attachment_path=data.get("attachment_path"),
        attachment_type=data.get("attachment_type"),
        attachment_name=data.get("attachment_name"),
    )
    db.session.add(msg)
    db.session.commit()
    payload = msg.to_dict()
    # Best-effort live push. Safe to ignore failures here — the polling layer
    # on the frontend is the guaranteed delivery path on multi-process hosts.
    try:
        socketio.emit("new_message", payload, room=f"conv_{conv_id}")
        if msg.parent_id:
            socketio.emit("thread_update", {"parent_id": msg.parent_id, "reply_count": payload["reply_count"]},
                           room=f"conv_{conv_id}")
    except Exception:
        pass

    # Web Push notification to the other members (works even if their tab
    # is closed/backgrounded, as long as they've enabled notifications).
    attachment_labels = {"audio": "🎤 Voice message", "video": "🎥 Video message",
                          "image": "📷 Photo", "file": "📎 File"}
    notif_body = msg.content or attachment_labels.get(msg.attachment_type, "New message")
    conv = Conversation.query.get(conv_id)
    notif_title = current_user.display_name if conv.type != "channel" else f"#{conv.name}"
    other_ids = [m.user_id for m in ConversationMember.query.filter_by(conversation_id=conv_id)
                 if m.user_id != current_user.id]
    for uid in other_ids:
        send_push_to_user(uid, notif_title, notif_body, url="/", tag=f"conv-{conv_id}")

    return jsonify(payload)


@app.route("/api/messages/<int:message_id>", methods=["PATCH"])
@login_required
def api_edit_message(message_id):
    msg = Message.query.get_or_404(message_id)
    if msg.sender_id != current_user.id or msg.deleted:
        return jsonify({"error": "Cannot edit this message"}), 403
    content = (request.get_json(force=True).get("content") or "").strip()
    if not content:
        return jsonify({"error": "Message can't be empty"}), 400
    msg.content = content
    msg.edited = True
    db.session.commit()
    payload = msg.to_dict()
    try:
        socketio.emit("message_edited", payload, room=f"conv_{msg.conversation_id}")
    except Exception:
        pass
    return jsonify(payload)


@app.route("/api/messages/<int:message_id>", methods=["DELETE"])
@login_required
def api_delete_message(message_id):
    msg = Message.query.get_or_404(message_id)
    if msg.sender_id != current_user.id:
        return jsonify({"error": "Cannot delete this message"}), 403
    if msg.attachment_path:
        try:
            fname = msg.attachment_path.rsplit("/", 1)[-1]
            fpath = os.path.join(UPLOAD_DIR, fname)
            if os.path.isfile(fpath):
                os.remove(fpath)
        except Exception:
            pass  # don't block the delete if the file is already gone/locked
    msg.deleted = True
    msg.content = None
    msg.attachment_path = None
    msg.attachment_type = None
    msg.attachment_name = None
    db.session.commit()
    payload = msg.to_dict()
    try:
        socketio.emit("message_deleted", payload, room=f"conv_{msg.conversation_id}")
    except Exception:
        pass
    return jsonify(payload)


# ----------------------------------------------------------------------------
# API: file / media upload
# ----------------------------------------------------------------------------
ALLOWED_MEDIA = {
    "image": {"png", "jpg", "jpeg", "gif", "webp"},
    "video": {"mp4", "webm", "mov"},
    "audio": {"mp3", "wav", "webm", "ogg", "m4a"},
}


def classify_ext(ext, hint=None):
    if hint in ("audio", "video"):
        return hint
    for kind, exts in ALLOWED_MEDIA.items():
        if ext in exts:
            return kind
    return "file"


@app.route("/api/upload", methods=["POST"])
@login_required
def api_upload():
    if "file" not in request.files:
        return jsonify({"error": "No file"}), 400
    f = request.files["file"]
    hint = request.form.get("kind")  # "audio" or "video" for recorded clips
    orig_name = secure_filename(f.filename) or "upload.bin"
    ext = orig_name.rsplit(".", 1)[-1].lower() if "." in orig_name else "bin"
    unique_name = f"{uuid.uuid4().hex}.{ext}"
    path = os.path.join(UPLOAD_DIR, unique_name)
    f.save(path)
    kind = classify_ext(ext, hint)
    return jsonify({
        "attachment_path": f"/uploads/{unique_name}",
        "attachment_type": kind,
        "attachment_name": orig_name,
    })


# ----------------------------------------------------------------------------
# API: profile
# ----------------------------------------------------------------------------
@app.route("/api/profile", methods=["PATCH"])
@login_required
def api_update_profile():
    data = request.get_json(force=True)
    display_name = (data.get("display_name") or "").strip()
    avatar_color = data.get("avatar_color")
    if display_name:
        current_user.display_name = display_name
    if avatar_color and isinstance(avatar_color, str) and avatar_color.startswith("#"):
        current_user.avatar_color = avatar_color
    db.session.commit()
    socketio.emit("profile_updated", current_user.to_dict(), broadcast=True)
    return jsonify(current_user.to_dict())


@app.route("/api/profile/password", methods=["POST"])
@login_required
def api_change_password():
    data = request.get_json(force=True)
    current_password = data.get("current_password", "")
    new_password = data.get("new_password", "")
    if not current_user.check_password(current_password):
        return jsonify({"error": "Current password is incorrect"}), 400
    if len(new_password) < 6:
        return jsonify({"error": "New password must be at least 6 characters"}), 400
    current_user.set_password(new_password)
    db.session.commit()
    return jsonify({"ok": True})


# ----------------------------------------------------------------------------
# API: push notifications (Web Push)
#
# Delivers background notifications for new messages and incoming calls even
# when the app tab isn't open/focused. Requires VAPID_PUBLIC_KEY and
# VAPID_PRIVATE_KEY to be set as environment variables (see README) — until
# they are, these endpoints simply report push as unavailable and the app
# keeps working normally without it.
# ----------------------------------------------------------------------------
@app.route("/api/push/vapid-public-key")
@login_required
def api_push_vapid_key():
    return jsonify({"publicKey": VAPID_PUBLIC_KEY if (PUSH_AVAILABLE and VAPID_PUBLIC_KEY) else None})


@app.route("/api/push/subscribe", methods=["POST"])
@login_required
def api_push_subscribe():
    data = request.get_json(force=True)
    endpoint = data.get("endpoint")
    keys = data.get("keys", {})
    if not endpoint or not keys.get("p256dh") or not keys.get("auth"):
        return jsonify({"error": "Invalid subscription"}), 400
    existing = PushSubscription.query.filter_by(endpoint=endpoint).first()
    if existing:
        existing.user_id = current_user.id
        existing.p256dh = keys["p256dh"]
        existing.auth = keys["auth"]
    else:
        db.session.add(PushSubscription(user_id=current_user.id, endpoint=endpoint,
                                         p256dh=keys["p256dh"], auth=keys["auth"]))
    db.session.commit()
    return jsonify({"ok": True})


@app.route("/api/push/unsubscribe", methods=["POST"])
@login_required
def api_push_unsubscribe():
    endpoint = (request.get_json(force=True) or {}).get("endpoint")
    if endpoint:
        PushSubscription.query.filter_by(endpoint=endpoint).delete()
        db.session.commit()
    return jsonify({"ok": True})


def send_push_to_user(user_id, title, body, url="/", tag=None):
    """Best-effort: deliver a Web Push notification to every device a user
    has subscribed on. Silently does nothing if push isn't configured, and
    prunes subscriptions the push service reports as dead/expired."""
    if not PUSH_AVAILABLE or not VAPID_PRIVATE_KEY:
        return
    subs = PushSubscription.query.filter_by(user_id=user_id).all()
    if not subs:
        return
    payload = json.dumps({"title": title, "body": body, "url": url, "tag": tag or "pulse"})
    for sub in subs:
        try:
            webpush(
                subscription_info=sub.to_subscription_info(),
                data=payload,
                vapid_private_key=VAPID_PRIVATE_KEY,
                vapid_claims={"sub": VAPID_CLAIMS_EMAIL},
            )
        except WebPushException as ex:
            status = getattr(ex.response, "status_code", None)
            if status in (404, 410):  # subscription no longer valid on the push service
                db.session.delete(sub)
                db.session.commit()
        except Exception:
            pass  # never let a notification failure break the request that triggered it


# ----------------------------------------------------------------------------
# API: meetings
# ----------------------------------------------------------------------------
@app.route("/api/meetings", methods=["GET"])
@login_required
def api_meetings():
    hosted = Meeting.query.filter_by(host_id=current_user.id)
    invited_ids = {p.meeting_id for p in MeetingParticipant.query.filter_by(user_id=current_user.id)}
    meetings = list(hosted) + [Meeting.query.get(mid) for mid in invited_ids]
    seen = {}
    for m in meetings:
        seen[m.id] = m
    result = sorted(seen.values(), key=lambda m: m.scheduled_time)
    return jsonify([m.to_dict() for m in result])


@app.route("/api/meetings", methods=["POST"])
@login_required
def api_create_meeting():
    data = request.get_json(force=True)
    title = data.get("title", "Meeting").strip() or "Meeting"
    scheduled_time = datetime.fromisoformat(data.get("scheduled_time"))
    duration = int(data.get("duration_minutes", 30))
    participant_ids = data.get("participant_ids", [])
    meeting = Meeting(title=title, host_id=current_user.id, scheduled_time=scheduled_time,
                       duration_minutes=duration)
    db.session.add(meeting)
    db.session.flush()
    for uid in participant_ids:
        db.session.add(MeetingParticipant(meeting_id=meeting.id, user_id=uid))
    db.session.commit()
    return jsonify(meeting.to_dict())


@app.route("/api/meetings/<int:meeting_id>", methods=["DELETE"])
@login_required
def api_delete_meeting(meeting_id):
    m = Meeting.query.get_or_404(meeting_id)
    if m.host_id != current_user.id:
        return jsonify({"error": "Only the host can cancel this meeting"}), 403
    db.session.delete(m)
    db.session.commit()
    return jsonify({"ok": True})


# ----------------------------------------------------------------------------
# API: calls (database-backed WebRTC signaling)
#
# Socket.IO's in-memory room broadcast only reaches clients whose connection
# happens to land on the same server process. On shared hosting without a
# message queue (e.g. Redis), a single account can end up spread across many
# Passenger worker processes, so Socket.IO-based call signaling silently
# fails to connect two people to each other. These endpoints do the same job
# — telling peers about each other and relaying SDP/ICE messages — through
# the shared database instead, so it works no matter which process answers
# any given request. Clients poll these on a short interval while in a call.
# ----------------------------------------------------------------------------
CALL_STALE_SECONDS = 15


def _cleanup_stale_presence(room=None):
    cutoff = datetime.utcnow() - timedelta(seconds=CALL_STALE_SECONDS)
    q = CallPresence.query.filter(CallPresence.last_seen < cutoff)
    if room:
        q = q.filter_by(room=room)
    q.delete(synchronize_session=False)

    # Signals are single-use (offer/answer/ICE candidate), so anything more
    # than a couple minutes old was either already consumed or abandoned by
    # a call that ended — safe to drop. Without this the table would grow
    # forever, which on shared hosting eventually costs both disk quota and
    # query speed.
    signal_cutoff = datetime.utcnow() - timedelta(minutes=5)
    sq = CallSignal.query.filter(CallSignal.created_at < signal_cutoff)
    if room:
        sq = sq.filter_by(room=room)
    sq.delete(synchronize_session=False)

    db.session.commit()


@app.route("/api/calls/<room>/join", methods=["POST"])
@login_required
def api_call_join(room):
    data = request.get_json(force=True) or {}
    conv_id = data.get("conversation_id")
    is_video = bool(data.get("is_video", True))
    _cleanup_stale_presence(room)
    existing = CallPresence.query.filter_by(room=room, user_id=current_user.id).first()
    is_fresh_join = existing is None
    if existing:
        existing.last_seen = datetime.utcnow()
        existing.is_video = is_video
        if conv_id:
            existing.conversation_id = conv_id
    else:
        db.session.add(CallPresence(room=room, user_id=current_user.id, conversation_id=conv_id,
                                     is_video=is_video, last_seen=datetime.utcnow()))
    db.session.commit()

    # Ring the other conversation members with a push notification — only on
    # a genuinely fresh join, not on every reconnect/heartbeat, and only if
    # nobody else was already in the room (otherwise this join is someone
    # accepting an existing call, not starting a new one).
    if is_fresh_join and conv_id:
        others_already_in_room = CallPresence.query.filter(
            CallPresence.room == room, CallPresence.user_id != current_user.id).count()
        if others_already_in_room == 0:
            call_kind = "video call" if is_video else "voice call"
            member_ids = [m.user_id for m in ConversationMember.query.filter_by(conversation_id=conv_id)
                          if m.user_id != current_user.id]
            for uid in member_ids:
                send_push_to_user(uid, current_user.display_name, f"📞 Incoming {call_kind}",
                                   url="/", tag=f"call-{room}")

    peers = CallPresence.query.filter(CallPresence.room == room, CallPresence.user_id != current_user.id).all()
    return jsonify({"peers": [p.user.to_dict() for p in peers]})


@app.route("/api/calls/<room>/heartbeat", methods=["POST"])
@login_required
def api_call_heartbeat(room):
    _cleanup_stale_presence(room)
    p = CallPresence.query.filter_by(room=room, user_id=current_user.id).first()
    if p:
        p.last_seen = datetime.utcnow()
        db.session.commit()
    peers = CallPresence.query.filter(CallPresence.room == room, CallPresence.user_id != current_user.id).all()
    return jsonify({"peers": [p2.user.to_dict() for p2 in peers]})


@app.route("/api/calls/<room>/leave", methods=["POST"])
@login_required
def api_call_leave(room):
    CallPresence.query.filter_by(room=room, user_id=current_user.id).delete()
    db.session.commit()
    return jsonify({"ok": True})


@app.route("/api/calls/<room>/signal", methods=["POST"])
@login_required
def api_call_signal(room):
    data = request.get_json(force=True)
    to_user_id = data.get("to_user_id")
    signal = data.get("signal")
    if not to_user_id or signal is None:
        return jsonify({"error": "Missing target or signal"}), 400
    db.session.add(CallSignal(room=room, from_user_id=current_user.id, to_user_id=to_user_id,
                               payload=json.dumps(signal)))
    db.session.commit()
    return jsonify({"ok": True})


@app.route("/api/calls/<room>/signals")
@login_required
def api_call_signals(room):
    since_id = request.args.get("since_id", default=0, type=int)
    sigs = (CallSignal.query
            .filter(CallSignal.room == room, CallSignal.to_user_id == current_user.id, CallSignal.id > since_id)
            .order_by(CallSignal.id.asc()).limit(100).all())
    result = []
    for s in sigs:
        from_user = User.query.get(s.from_user_id)
        result.append({
            "id": s.id,
            "from_user_id": s.from_user_id,
            "from_user": from_user.to_dict() if from_user else None,
            "signal": json.loads(s.payload),
        })
    return jsonify(result)


@app.route("/api/calls/incoming")
@login_required
def api_calls_incoming():
    """Active call rooms tied to conversations the current user belongs to,
    where someone else is present and the current user hasn't joined yet —
    i.e. calls that should show as "incoming" for this user."""
    _cleanup_stale_presence()
    my_conv_ids = [m.conversation_id for m in ConversationMember.query.filter_by(user_id=current_user.id)]
    if not my_conv_ids:
        return jsonify([])
    active = CallPresence.query.filter(CallPresence.conversation_id.in_(my_conv_ids)).all()
    my_active_rooms = {p.room for p in active if p.user_id == current_user.id}
    result = {}
    for p in active:
        if p.user_id == current_user.id or p.room in my_active_rooms or p.room in result:
            continue
        result[p.room] = {
            "room": p.room,
            "conversation_id": p.conversation_id,
            "is_video": p.is_video,
            "from": p.user.to_dict(),
        }
    return jsonify(list(result.values()))


# ----------------------------------------------------------------------------
# Socket.IO: presence & messaging
# ----------------------------------------------------------------------------
@socketio.on("connect")
def on_connect():
    if not current_user.is_authenticated:
        return False
    ONLINE_USERS.setdefault(current_user.id, set()).add(request.sid)
    current_user.is_online = True
    db.session.commit()
    join_room(f"user_{current_user.id}")
    emit("presence", {"user_id": current_user.id, "is_online": True}, broadcast=True)


@socketio.on("disconnect")
def on_disconnect():
    if not current_user.is_authenticated:
        return
    sids = ONLINE_USERS.get(current_user.id, set())
    sids.discard(request.sid)
    if not sids:
        current_user.is_online = False
        db.session.commit()
        emit("presence", {"user_id": current_user.id, "is_online": False}, broadcast=True)


@socketio.on("join_conversation")
def on_join_conversation(data):
    conv_id = data.get("conversation_id")
    member = ConversationMember.query.filter_by(conversation_id=conv_id, user_id=current_user.id).first()
    if member:
        join_room(f"conv_{conv_id}")


@socketio.on("send_message")
def on_send_message(data):
    conv_id = data.get("conversation_id")
    member = ConversationMember.query.filter_by(conversation_id=conv_id, user_id=current_user.id).first()
    if not member:
        return
    msg = Message(
        conversation_id=conv_id,
        sender_id=current_user.id,
        content=(data.get("content") or "").strip(),
        parent_id=data.get("parent_id"),
        attachment_path=data.get("attachment_path"),
        attachment_type=data.get("attachment_type"),
        attachment_name=data.get("attachment_name"),
    )
    db.session.add(msg)
    db.session.commit()
    payload = msg.to_dict()
    emit("new_message", payload, room=f"conv_{conv_id}")
    if msg.parent_id:
        emit("thread_update", {"parent_id": msg.parent_id, "reply_count": msg.to_dict()["reply_count"]},
             room=f"conv_{conv_id}")


@socketio.on("typing")
def on_typing(data):
    conv_id = data.get("conversation_id")
    emit("typing", {"conversation_id": conv_id, "user": current_user.to_dict()},
         room=f"conv_{conv_id}", include_self=False)


@socketio.on("edit_message")
def on_edit_message(data):
    msg = Message.query.get(data.get("message_id"))
    content = (data.get("content") or "").strip()
    if not msg or msg.sender_id != current_user.id or msg.deleted or not content:
        return
    msg.content = content
    msg.edited = True
    db.session.commit()
    emit("message_edited", msg.to_dict(), room=f"conv_{msg.conversation_id}")


@socketio.on("delete_message")
def on_delete_message(data):
    msg = Message.query.get(data.get("message_id"))
    if not msg or msg.sender_id != current_user.id:
        return
    msg.deleted = True
    msg.content = None
    msg.attachment_path = None
    msg.attachment_type = None
    msg.attachment_name = None
    db.session.commit()
    emit("message_deleted", msg.to_dict(), room=f"conv_{msg.conversation_id}")


# ----------------------------------------------------------------------------
# Socket.IO: calls (WebRTC mesh signaling) + meeting rooms
# ----------------------------------------------------------------------------
@socketio.on("call:invite")
def on_call_invite(data):
    """Ring the other members of a conversation."""
    conv_id = data.get("conversation_id")
    call_type = data.get("call_type", "video")
    conv = Conversation.query.get(conv_id)
    if not conv:
        return
    for m in conv.members:
        if m.user_id != current_user.id:
            emit("call:incoming", {
                "conversation_id": conv_id,
                "room": f"conv_{conv_id}",
                "call_type": call_type,
                "from": current_user.to_dict(),
            }, room=f"user_{m.user_id}")


@socketio.on("call:join")
def on_call_join(data):
    room = data["room"]
    my_sid = request.sid
    others = []
    try:
        for entry in socketio.server.manager.get_participants("/", f"call_{room}"):
            sid = entry[0] if isinstance(entry, (tuple, list)) else entry
            if sid != my_sid:
                others.append(sid)
    except Exception:
        others = []
    join_room(f"call_{room}")
    emit("call:existing-peers", {"peers": others}, room=my_sid)
    emit("call:peer-joined", {"peer": request.sid, "user": current_user.to_dict()},
         room=f"call_{room}", include_self=False)


@socketio.on("call:leave")
def on_call_leave(data):
    room = data["room"]
    leave_room(f"call_{room}")
    emit("call:peer-left", {"peer": request.sid}, room=f"call_{room}")


@socketio.on("call:signal")
def on_call_signal(data):
    """Relay SDP offers/answers and ICE candidates to a specific peer sid."""
    target = data.get("target")
    if target:
        emit("call:signal", {
            "from": request.sid,
            "signal": data.get("signal"),
            "user": current_user.to_dict(),
        }, room=target)


def bootstrap_db():
    """Create tables, run lightweight migrations, and seed default channels.
    Called at import time (so it also runs under Passenger/WSGI hosting,
    which never executes the __main__ block) and again at local dev startup.
    """
    with app.app_context():
        db.create_all()
        # lightweight auto-migration: add columns that were introduced after initial release
        import sqlalchemy
        from sqlalchemy import text
        inspector = sqlalchemy.inspect(db.engine)
        existing_cols = {c["name"] for c in inspector.get_columns("message")}
        if "deleted" not in existing_cols:
            with db.engine.connect() as conn:
                conn.execute(text("ALTER TABLE message ADD COLUMN deleted BOOLEAN DEFAULT 0"))
                conn.commit()

        # Indexes on message/conversation_member: these existed before the
        # columns were marked index=True in the model, and SQLAlchemy only
        # auto-creates indexes for brand-new tables — an already-existing
        # table needs them added explicitly. These are the columns filtered
        # on every single poll request, so this matters a lot for speed as
        # the tables grow.
        with db.engine.connect() as conn:
            conn.execute(text("CREATE INDEX IF NOT EXISTS ix_message_conversation_id ON message (conversation_id)"))
            conn.execute(text("CREATE INDEX IF NOT EXISTS ix_message_parent_id ON message (parent_id)"))
            conn.execute(text("CREATE INDEX IF NOT EXISTS ix_conversation_member_user_id "
                               "ON conversation_member (user_id)"))
            conn.execute(text("CREATE INDEX IF NOT EXISTS ix_conversation_member_conversation_id "
                               "ON conversation_member (conversation_id)"))
            conn.commit()

        # seed a couple of public channels so new installs have something to browse
        if not Conversation.query.filter_by(type="channel").first():
            general = Conversation(type="channel", name="general", description="Company-wide announcements",
                                    is_private=False)
            random_ch = Conversation(type="channel", name="random", description="Off-topic chat",
                                      is_private=False)
            db.session.add_all([general, random_ch])
            db.session.commit()


bootstrap_db()


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 5000))
    print(f"\n  Zoom-style Messenger running -> http://localhost:{port}\n")
    socketio.run(app, host="0.0.0.0", port=port, debug=True, allow_unsafe_werkzeug=True)
