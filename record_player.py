import errno
import hmac
import json
import os
import re
import secrets
import sys
import time
import webbrowser
from functools import partial
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import Request, urlopen

from spotify import (
    APP_URL,
    CALLBACK_HOST,
    CALLBACK_PATH,
    CALLBACK_PORT,
    authorization_url,
    get_client_id,
    request_json,
    request_token,
)


PLAYER_URL = "https://api.spotify.com/v1/me/player"
SEARCH_URL = "https://api.spotify.com/v1/search"
TRACKS_URL = "https://api.spotify.com/v1/tracks"
PLAYER_SCOPES = "user-read-playback-state user-modify-playback-state streaming user-read-email user-read-private"
TRACK_ID = re.compile(r"[A-Za-z0-9]{22}")
DEVICE_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
SESSION_COOKIE = "music_app_session"
LOCAL_PLAYBACK_CACHE_SECONDS = 6
TRACK_SKIP_ACTIONS = {"previous": "skipping_prev", "next": "skipping_next"}
STATIC_DIR = Path(__file__).with_name("player")
STATIC_ROUTES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/player.css": ("player.css", "text/css; charset=utf-8"),
    "/player.js": ("player.js", "application/javascript; charset=utf-8"),
}


class SeekUnavailable(Exception):
    pass


class OutputUnavailable(Exception):
    pass


def track_view(item):
    album = item.get("album") or {}
    images = album.get("images") or []
    link = (item.get("external_urls") or {}).get("spotify")
    return {
        "key": item.get("uri") or item.get("id") or link,
        "title": item.get("name"),
        "artist": ", ".join(artist["name"] for artist in item.get("artists") or []),
        "album": album.get("name"),
        "cover": images[0].get("url") if images else None,
        "link": link,
        "duration": item.get("duration_ms") or 0,
    }


def playback_view(playback, local=False):
    playback = playback or {}
    item = playback.get("item") or {}
    device = playback.get("device") or {}
    playing = bool(playback.get("is_playing"))
    actions = playback.get("actions") or {}
    disallowed = actions.get("disallows") or actions
    action = ("pausing" if playing else "resuming") if local else "transferring_playback"
    view = {
        "connected": True,
        "playing": playing,
        "isLocal": local,
        "canToggle": bool(device) and not (device.get("is_restricted") or disallowed.get(action)),
        "canSeek": False,
        "device": device.get("name"),
        "progress": playback.get("progress_ms") or 0,
        "item": None,
    }
    for direction, restriction in TRACK_SKIP_ACTIONS.items():
        view[direction] = bool(
            item and device and not (device.get("is_restricted") or disallowed.get(restriction))
        )
    if item.get("type") == "track":
        view["item"] = track_view(item)
        view["canSeek"] = bool(
            view["item"]["key"]
            and view["item"]["duration"] > 0
            and device
            and not (device.get("is_restricted") or disallowed.get("seeking"))
        )
    return view


class SpotifySession:
    def __init__(self, client_id, redirect_uri):
        self.client_id = client_id
        self.redirect_uri = redirect_uri
        self.lock = Lock()
        self.pending = None
        self.token = None
        self.expires_at = 0
        self.local_playback = None

    def start_sign_in(self):
        state = secrets.token_urlsafe(32)
        verifier = secrets.token_urlsafe(64)
        with self.lock:
            self.pending = (state, verifier, time.time() + 300)
        return authorization_url(self.client_id, verifier, state, PLAYER_SCOPES, redirect_uri=self.redirect_uri)

    def finish_sign_in(self, query):
        returned_state = query.get("state", [""])[0]
        code = query.get("code", [""])[0]
        with self.lock:
            if self.pending is None:
                return "expired"
            state, verifier, deadline = self.pending
            if time.time() >= deadline:
                self.pending = None
                return "expired"
            if not hmac.compare_digest(returned_state.encode("utf-8"), state.encode("ascii")):
                return "expired"
            self.pending = None
            if query.get("error") or not code:
                return "declined"
            token = request_token(
                self.client_id,
                grant_type="authorization_code",
                code=code,
                redirect_uri=self.redirect_uri,
                code_verifier=verifier,
            )
            self.local_playback = None
            self.set_token(token)
        return None

    def set_token(self, token):
        self.expires_at = time.time() + token["expires_in"] - 30
        self.token = token

    def browser_token(self):
        with self.lock:
            if self.token is None:
                return {"connected": False}
            if time.time() >= self.expires_at:
                self.refresh_token()
            return {"connected": True, "accessToken": self.token["access_token"]}

    def refresh_token(self):
        refresh_token = self.token["refresh_token"]
        try:
            refreshed = request_token(
                self.client_id,
                grant_type="refresh_token",
                refresh_token=refresh_token,
            )
        except HTTPError as error:
            if error.code in (400, 401):
                self.token = None
            raise
        refreshed["refresh_token"] = refreshed.get("refresh_token") or refresh_token
        self.set_token(refreshed)

    def search_tracks(self, query):
        parameters = urlencode({"q": query, "type": "track", "limit": 10})
        with self.lock:
            if self.token is None:
                return {"connected": False}
            results = self.send_spotify_request(f"{SEARCH_URL}?{parameters}")
        items = ((results or {}).get("tracks") or {}).get("items") or []
        tracks = [
            {**track_view(item), "id": item["id"], "playable": item.get("is_playable") is not False}
            for item in items
            if item and TRACK_ID.fullmatch(item.get("id") or "")
        ]
        return {"connected": True, "tracks": tracks}

    def get_playback(self):
        return self.send_spotify_request(PLAYER_URL) or {}

    def send_device_command(self, action, device, **parameters):
        query = urlencode({"device_id": device["id"], **parameters})
        method = "POST" if action in TRACK_SKIP_ACTIONS else "PUT"
        self.send_spotify_request(f"{PLAYER_URL}/{action}?{query}", method=method)
        return {"connected": True, "isLocal": True, "device": device["name"]}

    def find_browser_device(self, active, device_id):
        if active.get("id") == device_id and not active.get("is_restricted"):
            return active

        for delay in (0, 0.2, 0.4):
            time.sleep(delay)
            result = self.send_spotify_request(f"{PLAYER_URL}/devices") or {}
            for device in result.get("devices") or []:
                if device.get("id") == device_id and not device.get("is_restricted"):
                    return device
        raise OutputUnavailable("Spotify hasn’t found this browser yet. Try again in a moment.")

    def transfer_playback(self, device, *, play=False):
        self.send_spotify_request(PLAYER_URL, method="PUT", body={"device_ids": [device["id"]], "play": play})

    def wait_for_playing_track(self, device_id, expected_ids):
        for delay in (0, 0.2, 0.35, 0.55, 0.8):
            time.sleep(delay)
            active = self.get_playback()
            if not active.get("is_playing") or (active.get("device") or {}).get("id") != device_id:
                continue
            item = active.get("item") or {}
            playing_ids = {
                item.get("id"),
                (item.get("uri") or "").removeprefix("spotify:track:"),
                (item.get("linked_from") or {}).get("id"),
            }
            if playing_ids & expected_ids:
                return playback_view(active, local=True)
        return None

    def start_track(self, track_id, device, current, local):
        try:
            track = self.send_spotify_request(f"{TRACKS_URL}/{track_id}") or {}
        except HTTPError as error:
            if error.code not in (403, 404):
                raise
            track = {}
        if track.get("is_playable") is False:
            raise OutputUnavailable("This track is unavailable for playback on your Spotify account.")

        track_uri = f"spotify:track:{track.get('id') or track_id}"
        album = track.get("album") or {}
        album_id = album.get("id") or ""
        album_uri = album.get("uri") or f"spotify:album:{album_id}"
        if not local:
            self.transfer_playback(device)
            if current.get("item"):
                self.wait_for_device(device["id"])

        commands = []
        if re.fullmatch(r"spotify:album:[A-Za-z0-9]{22}", album_uri):
            number = track.get("track_number")
            offset = {"uri": track_uri}
            if track.get("disc_number") == 1 and isinstance(number, int) and number > 0:
                offset = {"position": number - 1}
            commands.append({"context_uri": album_uri, "offset": offset, "position_ms": 0})
        commands.append({"uris": [track_uri], "position_ms": 0})
        url = f"{PLAYER_URL}/play?{urlencode({'device_id': device['id']})}"
        expected_ids = {track_id}
        if track.get("id"):
            expected_ids.add(track["id"])
        for index, body in enumerate(commands):
            try:
                self.send_spotify_request(url, method="PUT", body=body)
            except HTTPError as error:
                if error.code not in (400, 404) or index == len(commands) - 1:
                    raise
                continue
            view = self.wait_for_playing_track(device["id"], expected_ids)
            if view is not None:
                return view
        raise OutputUnavailable("Spotify didn’t start the selected track in this browser. Try again.")

    def wait_for_device(self, device_id):
        for attempt in range(5):
            current = self.get_playback()
            if (current.get("device") or {}).get("id") == device_id:
                return current
            if attempt < 4:
                time.sleep(0.3)
        raise OutputUnavailable("Spotify is still switching devices. Try the playback action again.")

    def skip_track(self, action, device, current):
        item = current.get("item") or {}
        track_uri = item.get("uri")
        progress = current.get("progress_ms") or 0
        self.send_device_command(action, device)

        for delay in (0.1, 0.2, 0.3):
            time.sleep(delay)
            latest = self.get_playback()
            if (latest.get("device") or {}).get("id") != device["id"]:
                continue
            latest_item = latest.get("item") or {}
            if latest_item and latest_item.get("uri") != track_uri:
                return playback_view(latest, local=True)
            # Spotify sometimes restarts the current track on the first previous command.
            if action == "previous" and track_uri and latest_item.get("uri") == track_uri:
                latest_progress = latest.get("progress_ms")
                if progress >= 3000 and latest_progress is not None and latest_progress < 1500:
                    self.send_device_command(action, device)
                    return playback_view(latest, local=True)

        # The regular playback poll will pick up changes Spotify hasn't reported yet.
        return playback_view(current, local=True)

    def player_request(self, action=None, *, device_id=None, offset_ms=0, track_key=None, track_id=None):
        with self.lock:
            if self.token is None:
                return {"connected": False}

            if action and not device_id:
                raise OutputUnavailable("Wait for browser audio to connect before playing a track.")

            if action in ("play", "pause") and not track_id and self.local_playback:
                device, seen_at = self.local_playback
                if device["id"] == device_id and time.monotonic() - seen_at < LOCAL_PLAYBACK_CACHE_SECONDS:
                    try:
                        return self.send_device_command(action, device)
                    except HTTPError as error:
                        if error.code != 404:
                            raise
                        self.local_playback = None

            current = self.get_playback()
            active = current.get("device") or {}
            local = bool(device_id and active.get("id") == device_id and not active.get("is_restricted"))
            self.local_playback = (active, time.monotonic()) if local else None
            view = playback_view(current, local)
            if action is None:
                return view

            if action in TRACK_SKIP_ACTIONS and not view[action]:
                raise OutputUnavailable("Spotify can’t skip in that direction from the current track.")

            if action == "seek":
                item = view["item"]
                if item is None or item["key"] != track_key:
                    raise SeekUnavailable("The track changed. Turn the record again to seek.")
                if not view["canSeek"]:
                    raise SeekUnavailable("Seeking is unavailable for this Spotify track or device.")

            device = self.find_browser_device(active, device_id)
            output = {"connected": True, "isLocal": True, "device": device["name"]}
            if action in TRACK_SKIP_ACTIONS:
                if not local:
                    self.transfer_playback(device, play=view["playing"])
                    current = self.wait_for_device(device["id"])
                return self.skip_track(action, device, current)

            if action == "play":
                if track_id:
                    return self.start_track(track_id, device, current, local)
                if not local and current.get("item"):
                    self.transfer_playback(device, play=True)
                    return output

            if action == "seek":
                if not local:
                    self.transfer_playback(device)
                    current = self.wait_for_device(device["id"])
                    view = playback_view(current, local=True)
                    if not view["item"] or view["item"]["key"] != track_key:
                        raise SeekUnavailable("The track changed. Turn the record again to seek.")
                position = max(0, min(item["duration"] - 1, view["progress"] + offset_ms))
                output = self.send_device_command(action, device, position_ms=position)
                return {**output, "progress": position}
            return self.send_device_command(action, device)

    def send_spotify_request(self, url, *, method="GET", body=None):
        if time.time() >= self.expires_at:
            self.refresh_token()
        data = json.dumps(body).encode("utf-8") if body is not None else None

        for attempt in range(2):
            request = Request(
                url, data=data, method=method, headers={"Authorization": f"Bearer {self.token['access_token']}"}
            )
            if data is not None:
                request.add_header("Content-Type", "application/json")
            try:
                if method == "GET":
                    return request_json(request)
                # Successful player commands can return an empty body.
                with urlopen(request, timeout=10):
                    return None
            except HTTPError as error:
                if error.code != 401 or attempt:
                    raise
                self.refresh_token()


def player_headers(content_type):
    return {
        "Content-Type": content_type,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": (
            "default-src 'self'; img-src 'self' https:; frame-ancestors 'none'; base-uri 'none'; "
            "script-src 'self' https://sdk.scdn.co; frame-src https://sdk.scdn.co https://open.spotify.com; "
            "connect-src 'self' https://*.spotify.com https://*.scdn.co wss://*.spotify.com; "
            "media-src 'self' blob: https://*.scdn.co https://*.spotifycdn.com",
        ),
    }


class PlayerRoutes:
    def send_json(self, status, data):
        return self.send_content(status, json.dumps(data).encode("utf-8"), "application/json")

    def redirect(self, location, *, cookie=None):
        headers = {"Location": location}
        if cookie:
            headers["Set-Cookie"] = cookie
        return self.send_content(303, headers=headers)

    def do_GET(self):
        origin = self.request_origin()
        if not origin:
            return self.send_error(403)
        url = urlsplit(self.path)
        if url.path in STATIC_ROUTES:
            filename, content_type = STATIC_ROUTES[url.path]
            return self.send_content(200, (STATIC_DIR / filename).read_bytes(), content_type)

        session = self.get_session(origin)
        if url.path == "/connect":
            return self.connect_spotify(origin, session)
        elif url.path == CALLBACK_PATH:
            try:
                error = session.finish_sign_in(parse_qs(url.query)) if session else "expired"
            except (URLError, TimeoutError):
                error = "failed"
            return self.redirect(f"/?auth={error}" if error else "/")
        elif url.path == "/api/playback":
            if not session:
                return self.send_json(200, {"connected": False})
            device_id = parse_qs(url.query).get("device", [""])[0]
            device_id = device_id if DEVICE_ID.fullmatch(device_id) else None
            return self.send_spotify_response(partial(session.player_request, device_id=device_id), session)
        elif url.path == "/api/search":
            if not session:
                return self.send_json(401, {"connected": False, "error": "Connect Spotify again to search."})
            query = parse_qs(url.query).get("q", [""])[0].strip()
            if not query or len(query) > 250:
                return self.send_json(400, {"error": "Enter a search between 1 and 250 characters."})
            return self.send_spotify_response(partial(session.search_tracks, query), session)
        return self.send_error(404)

    def do_POST(self):
        origin = self.request_origin()
        if not origin or self.headers.get("Origin") != origin:
            return self.send_error(403)
        url = urlsplit(self.path)
        session = self.get_session(origin)
        if not session:
            return self.send_json(401, {"connected": False, "error": "Connect Spotify again to continue."})
        if url.path == "/api/browser-token":
            return self.send_spotify_response(session.browser_token, session)
        actions = {
            "/api/play": "play", "/api/pause": "pause", "/api/seek": "seek",
            "/api/previous": "previous", "/api/next": "next",
        }
        action = actions.get(url.path)
        if not action:
            return self.send_error(404)
        query = parse_qs(url.query, keep_blank_values=True)
        device_id = query.get("device", [""])[0]
        if not DEVICE_ID.fullmatch(device_id):
            return self.send_json(400, {"error": "Wait for browser audio to connect before playing a track."})
        parameters = {"device_id": device_id}
        if action == "seek":
            try:
                parameters.update(offset_ms=int(query["offset_ms"][0]), track_key=query["track"][0])
            except (KeyError, ValueError):
                return self.send_json(400, {"error": "Choose a valid seek amount and track."})
        elif action == "play" and "track" in query:
            track_id = query["track"][0]
            if not TRACK_ID.fullmatch(track_id):
                return self.send_json(400, {"error": "Choose a valid Spotify track."})
            parameters["track_id"] = track_id
        return self.send_spotify_response(partial(session.player_request, action, **parameters), session, player_command=True)

    def send_spotify_response(self, fetch, session, *, player_command=False):
        try:
            data = fetch()
        except (SeekUnavailable, OutputUnavailable) as error:
            return self.send_json(409, {"error": str(error)})
        except HTTPError as error:
            if error.code == 401 or session.token is None:
                return self.send_json(401, {"connected": False, "error": "Connect Spotify again to continue."})
            elif error.code == 403:
                message = "Spotify blocked this action. Check your account and active device." if player_command else "Spotify search is unavailable for this account."
                return self.send_json(403, {"error": message})
            elif error.code == 404 and player_command:
                return self.send_json(404, {"error": "Select a song or reconnect browser audio to start playback."})
            elif error.code == 429:
                retry_after = error.headers.get("Retry-After")
                return self.send_json(429, {"error": "Spotify is rate limiting requests.", "retryAfter": retry_after})
            return self.send_json(502, {"error": "Spotify is temporarily unavailable."})
        except (URLError, TimeoutError):
            return self.send_json(502, {"error": "Could not reach Spotify."})
        else:
            return self.send_json(200, data)


class PlayerHandler(PlayerRoutes, BaseHTTPRequestHandler):
    timeout = 10

    def log_message(self, format, *args):
        # Spotify redirects here with a one-time authorization code in the URL.
        pass

    def send_content(self, status, body=b"", content_type="text/plain", headers=None):
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        for name, value in {**player_headers(content_type), **(headers or {})}.items():
            self.send_header(name, value)
        self.end_headers()
        if body:
            self.wfile.write(body)

    def request_origin(self):
        return self.server.app_origins.get(self.headers.get("Host", "").lower())

    def get_session(self, origin):
        try:
            cookie = SimpleCookie(self.headers.get("Cookie", "")).get(SESSION_COOKIE)
        except CookieError:
            return None
        session = self.server.sessions.get(cookie.value) if cookie else None
        return session if session and session.redirect_uri == f"{origin}{CALLBACK_PATH}" else None

    def connect_spotify(self, origin, session):
        if not self.server.client_id:
            return self.redirect("/?auth=setup")
        if session:
            return self.redirect(session.start_sign_in())

        session_id = secrets.token_urlsafe(32)
        session = SpotifySession(self.server.client_id, f"{origin}{CALLBACK_PATH}")
        self.server.sessions[session_id] = session
        cookie = f"{SESSION_COOKIE}={session_id}; Path=/; HttpOnly; SameSite=Lax"
        if origin.startswith("https://"):
            cookie += "; Secure"
        return self.redirect(session.start_sign_in(), cookie=cookie)


def run_player():
    preview_origin = os.environ.get("MUSIC_APP_ORIGIN", "").strip().rstrip("/")
    if preview_origin and not re.fullmatch(r"https://[A-Za-z0-9.-]+(?::[0-9]+)?", preview_origin):
        print("Set MUSIC_APP_ORIGIN to an HTTPS address without a path.", file=sys.stderr)
        return 1
    origins = (APP_URL, preview_origin.lower()) if preview_origin else (APP_URL,)
    try:
        server = ThreadingHTTPServer((CALLBACK_HOST, CALLBACK_PORT), PlayerHandler)
    except OSError as error:
        if error.errno in (errno.EPERM, errno.EACCES):
            print("Run Music App from macOS Terminal to allow the local player to start.", file=sys.stderr)
        else:
            print(f"Could not start the record player at {APP_URL}: {error.strerror}", file=sys.stderr)
        return 1

    with server:
        server.app_origins = {urlsplit(origin).netloc: origin for origin in origins}
        server.client_id = get_client_id()
        server.sessions = {}
        print(f"Record player: {APP_URL}\nPress Ctrl+C to stop.", flush=True)
        try:
            webbrowser.open(APP_URL)
        except webbrowser.Error:
            pass
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            print("\nStopped.")
    return 0
