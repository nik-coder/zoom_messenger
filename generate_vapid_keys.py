"""
One-time helper: generates a VAPID key pair for Web Push notifications.

Run this once, inside your app's virtualenv on the server:

    python3 generate_vapid_keys.py

Then copy the two printed values into cPanel's Setup Python App page, under
"Environment variables":

    VAPID_PRIVATE_KEY = <the private key value>
    VAPID_PUBLIC_KEY  = <the public key value>

Restart the app afterward. Push notifications will then work automatically —
no other code changes needed. Keep VAPID_PRIVATE_KEY secret; it's what proves
notifications are coming from your server. You only need to run this once
per deployment (running it again generates a *different* key pair, which
would invalidate any notifications already-subscribed browsers expect, so
don't rerun it casually after people have enabled notifications).
"""
import base64

from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives import serialization

private_key = ec.generate_private_key(ec.SECP256R1())
public_key = private_key.public_key()

private_value = private_key.private_numbers().private_value.to_bytes(32, "big")
private_b64 = base64.urlsafe_b64encode(private_value).rstrip(b"=").decode()

public_bytes = public_key.public_bytes(
    encoding=serialization.Encoding.X962,
    format=serialization.PublicFormat.UncompressedPoint,
)
public_b64 = base64.urlsafe_b64encode(public_bytes).rstrip(b"=").decode()

print("\nAdd these as Environment variables in cPanel's Setup Python App page,\nthen restart the app:\n")
print(f"VAPID_PRIVATE_KEY = {private_b64}")
print(f"VAPID_PUBLIC_KEY  = {public_b64}")
print()
