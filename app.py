import json
import os
import re

from cryptography.fernet import Fernet, InvalidToken
from flask import Flask, Response, request

from record_player import CALLBACK_PATH, PlayerRoutes, SpotifySession, player_headers


app = Flask(__name__, static_folder=None)
HOSTED_COOKIE = "__Host-record-player"
SESSION_AGE = 180 * 24 * 60 * 60


def configured_origins():
    production_host = os.environ.get("VERCEL_PROJECT_PRODUCTION_URL", "")
    deployment_host = os.environ.get("VERCEL_URL", "")
    origins = [os.environ.get("MUSIC_APP_ORIGIN", "").strip().rstrip("/")]
    origins.extend(f"https://{host}" for host in (production_host, deployment_host) if host)
    return {origin[8:].lower(): origin.lower() for origin in origins
            if re.fullmatch(r"https://[A-Za-z0-9.-]+(?::[0-9]+)?", origin)}


class HostedPlayer(PlayerRoutes):
    def __init__(self):
        self.path = request.full_path
        self.headers = request.headers
        self.client_id = os.environ.get("SPOTIFY_CLIENT_ID", "").strip()
        self.session = None
        self.original_state = None
        key = os.environ.get("MUSIC_APP_SESSION_KEY", "").strip()
        try:
            self.cipher = Fernet(key.encode("ascii")) if key else None
        except (ValueError, UnicodeError):
            self.cipher = None

    def request_origin(self):
        return configured_origins().get(request.host.lower())

    def session_state(self):
        return {
            "redirect_uri": self.session.redirect_uri,
            "pending": self.session.pending,
            "token": self.session.token,
            "expires_at": self.session.expires_at,
        }

    def get_session(self, origin):
        cookie = request.cookies.get(HOSTED_COOKIE)
        if not cookie or not self.cipher or not self.client_id:
            return None
        try:
            state = json.loads(self.cipher.decrypt(cookie.encode("ascii"), ttl=SESSION_AGE))
        except (InvalidToken, ValueError):
            return None
        redirect_uri = f"{origin}{CALLBACK_PATH}"
        if state.get("redirect_uri") != redirect_uri:
            return None

        self.session = SpotifySession(self.client_id, redirect_uri)
        self.session.pending = state["pending"]
        self.session.token = state["token"]
        self.session.expires_at = state["expires_at"]
        self.original_state = self.session_state()
        return self.session

    def connect_spotify(self, origin, session):
        if not self.cipher or not self.client_id:
            return self.redirect("/?auth=hosting-setup")
        self.session = session or SpotifySession(self.client_id, f"{origin}{CALLBACK_PATH}")
        return self.redirect(self.session.start_sign_in())

    def send_content(self, status, body=b"", content_type="text/plain", headers=None):
        response = Response(body, status, {**player_headers(content_type), **(headers or {})})
        if self.session is not None:
            state = self.session_state()
            if state != self.original_state:
                if state["token"] is not None or state["pending"] is not None:
                    sealed = self.cipher.encrypt(json.dumps(state).encode("utf-8")).decode("ascii")
                    age = SESSION_AGE if state["token"] is not None else 300
                    response.set_cookie(HOSTED_COOKIE, sealed, max_age=age, secure=True, httponly=True,
                                        samesite="Lax", path="/")
                else:
                    response.delete_cookie(HOSTED_COOKIE, secure=True, httponly=True, samesite="Lax", path="/")
        return response

    def send_error(self, status):
        return self.send_json(status, {"error": "Request not allowed." if status == 403 else "Page not found."})


@app.route("/", defaults={"path": ""}, methods=["GET", "POST"])
@app.route("/<path:path>", methods=["GET", "POST"])
def route_player(path):
    player = HostedPlayer()
    return player.do_POST() if request.method == "POST" else player.do_GET()
