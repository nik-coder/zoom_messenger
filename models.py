import uuid
from datetime import datetime
from flask_sqlalchemy import SQLAlchemy
from flask_login import UserMixin
from werkzeug.security import generate_password_hash, check_password_hash

db = SQLAlchemy()


def gen_uuid():
    return uuid.uuid4().hex


class User(UserMixin, db.Model):
    id = db.Column(db.Integer, primary_key=True)
    username = db.Column(db.String(80), unique=True, nullable=False)
    display_name = db.Column(db.String(120), nullable=False)
    password_hash = db.Column(db.String(255), nullable=False)
    avatar_color = db.Column(db.String(7), default="#6C5CE7")
    is_online = db.Column(db.Boolean, default=False)
    created_at = db.Column(db.DateTime, default=datetime.utcnow)

    def set_password(self, pw):
        self.password_hash = generate_password_hash(pw)

    def check_password(self, pw):
        return check_password_hash(self.password_hash, pw)

    def initials(self):
        parts = self.display_name.split()
        if len(parts) >= 2:
            return (parts[0][0] + parts[1][0]).upper()
        return self.display_name[:2].upper()

    def to_dict(self):
        return {
            "id": self.id,
            "username": self.username,
            "display_name": self.display_name,
            "avatar_color": self.avatar_color,
            "initials": self.initials(),
            "is_online": self.is_online,
        }


class Conversation(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    type = db.Column(db.String(10), nullable=False)  # dm, group, channel
    name = db.Column(db.String(120))
    description = db.Column(db.String(300))
    is_private = db.Column(db.Boolean, default=False)
    created_by = db.Column(db.Integer, db.ForeignKey("user.id"))
    created_at = db.Column(db.DateTime, default=datetime.utcnow)

    members = db.relationship("ConversationMember", backref="conversation", cascade="all, delete-orphan")
    messages = db.relationship("Message", backref="conversation", cascade="all, delete-orphan",
                                order_by="Message.created_at")

    def to_dict(self, current_user_id=None):
        d = {
            "id": self.id,
            "type": self.type,
            "name": self.name,
            "description": self.description,
            "is_private": self.is_private,
            "created_by": self.created_by,
            "member_ids": [m.user_id for m in self.members],
        }
        if self.type == "dm" and current_user_id:
            other = next((m.user for m in self.members if m.user_id != current_user_id), None)
            if other:
                d["name"] = other.display_name
                d["dm_user"] = other.to_dict()
        return d


class ConversationMember(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    conversation_id = db.Column(db.Integer, db.ForeignKey("conversation.id"), index=True)
    user_id = db.Column(db.Integer, db.ForeignKey("user.id"), index=True)
    role = db.Column(db.String(20), default="member")
    joined_at = db.Column(db.DateTime, default=datetime.utcnow)

    user = db.relationship("User")


class Message(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    conversation_id = db.Column(db.Integer, db.ForeignKey("conversation.id"), index=True)
    sender_id = db.Column(db.Integer, db.ForeignKey("user.id"))
    content = db.Column(db.Text)
    parent_id = db.Column(db.Integer, db.ForeignKey("message.id"), nullable=True, index=True)
    attachment_path = db.Column(db.String(300), nullable=True)
    attachment_type = db.Column(db.String(30), nullable=True)  # file, image, audio, video
    attachment_name = db.Column(db.String(200), nullable=True)
    created_at = db.Column(db.DateTime, default=datetime.utcnow)
    edited = db.Column(db.Boolean, default=False)
    deleted = db.Column(db.Boolean, default=False)

    sender = db.relationship("User")
    replies = db.relationship("Message", backref=db.backref("parent", remote_side=[id]))

    def to_dict(self, reply_count=None):
        if reply_count is None:
            reply_count = Message.query.filter_by(parent_id=self.id).count()
        if self.deleted:
            return {
                "id": self.id,
                "conversation_id": self.conversation_id,
                "sender": self.sender.to_dict() if self.sender else None,
                "content": None,
                "parent_id": self.parent_id,
                "attachment_path": None,
                "attachment_type": None,
                "attachment_name": None,
                "created_at": self.created_at.isoformat(),
                "edited": self.edited,
                "deleted": True,
                "reply_count": reply_count,
            }
        return {
            "id": self.id,
            "conversation_id": self.conversation_id,
            "sender": self.sender.to_dict() if self.sender else None,
            "content": self.content,
            "parent_id": self.parent_id,
            "attachment_path": self.attachment_path,
            "attachment_type": self.attachment_type,
            "attachment_name": self.attachment_name,
            "created_at": self.created_at.isoformat(),
            "edited": self.edited,
            "deleted": False,
            "reply_count": reply_count,
        }


class Meeting(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    title = db.Column(db.String(150), nullable=False)
    host_id = db.Column(db.Integer, db.ForeignKey("user.id"))
    scheduled_time = db.Column(db.DateTime, nullable=False)
    duration_minutes = db.Column(db.Integer, default=30)
    room_id = db.Column(db.String(40), unique=True, default=gen_uuid)
    created_at = db.Column(db.DateTime, default=datetime.utcnow)

    host = db.relationship("User")
    participants = db.relationship("MeetingParticipant", backref="meeting", cascade="all, delete-orphan")

    def to_dict(self):
        return {
            "id": self.id,
            "title": self.title,
            "host": self.host.to_dict() if self.host else None,
            "scheduled_time": self.scheduled_time.isoformat(),
            "duration_minutes": self.duration_minutes,
            "room_id": self.room_id,
            "participants": [p.user.to_dict() for p in self.participants],
        }


class MeetingParticipant(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    meeting_id = db.Column(db.Integer, db.ForeignKey("meeting.id"))
    user_id = db.Column(db.Integer, db.ForeignKey("user.id"))

    user = db.relationship("User")


class CallPresence(db.Model):
    """Tracks who is currently active in a call room, via periodic heartbeats
    from the client. Used instead of in-memory Socket.IO room membership,
    since that doesn't survive being spread across multiple Passenger worker
    processes on shared hosting. A row is considered "live" as long as its
    last_seen is recent; stale rows are cleaned up opportunistically.
    """
    id = db.Column(db.Integer, primary_key=True)
    room = db.Column(db.String(80), index=True, nullable=False)
    user_id = db.Column(db.Integer, db.ForeignKey("user.id"), nullable=False)
    conversation_id = db.Column(db.Integer, nullable=True)
    is_video = db.Column(db.Boolean, default=True)
    joined_at = db.Column(db.DateTime, default=datetime.utcnow)
    last_seen = db.Column(db.DateTime, default=datetime.utcnow)

    user = db.relationship("User")

    __table_args__ = (db.UniqueConstraint("room", "user_id", name="uq_call_presence_room_user"),)


class CallSignal(db.Model):
    """A store-and-forward mailbox for WebRTC SDP offers/answers and ICE
    candidates, polled by the recipient. Same reasoning as CallPresence: a
    plain database row works reliably no matter which server process
    handles the request, unlike an in-memory Socket.IO relay.
    """
    id = db.Column(db.Integer, primary_key=True)
    room = db.Column(db.String(80), index=True, nullable=False)
    from_user_id = db.Column(db.Integer, db.ForeignKey("user.id"), nullable=False)
    to_user_id = db.Column(db.Integer, db.ForeignKey("user.id"), nullable=False, index=True)
    payload = db.Column(db.Text, nullable=False)
    created_at = db.Column(db.DateTime, default=datetime.utcnow)


class PushSubscription(db.Model):
    """A browser's Web Push subscription (one row per browser/device a user
    has enabled notifications on). Used to deliver background notifications
    for new messages and incoming calls even when the app isn't open.
    """
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey("user.id"), nullable=False, index=True)
    endpoint = db.Column(db.String(500), unique=True, nullable=False)
    p256dh = db.Column(db.String(255), nullable=False)
    auth = db.Column(db.String(255), nullable=False)
    created_at = db.Column(db.DateTime, default=datetime.utcnow)

    user = db.relationship("User")

    def to_subscription_info(self):
        return {"endpoint": self.endpoint, "keys": {"p256dh": self.p256dh, "auth": self.auth}}
