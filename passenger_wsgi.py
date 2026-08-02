"""
Entry point for cPanel's "Setup Python App" (Passenger/WSGI).

In the Setup Python App form, set:
  Application startup file : passenger_wsgi.py
  Application Entry point  : application

Passenger imports this file and calls the WSGI-callable named
"application" on every request — it never runs app.py's __main__ block,
which is why app.py creates its database tables at import time instead of
inside `if __name__ == "__main__":`.
"""
import sys
import os

sys.path.insert(0, os.path.dirname(__file__))

from app import app as application  # noqa: E402  (Flask app is a valid WSGI callable)
