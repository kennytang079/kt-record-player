import argparse
import errno
import hmac
import secrets
import sys
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlsplit
from urllib.request import Request

from spotify import (
    CALLBACK_HOST,
    CALLBACK_PATH,
    CALLBACK_PORT,
    REDIRECT_URI,
    authorization_url,
    get_client_id,
    request_json,
    request_token,
)


PLAYBACK_URL = "https://api.spotify.com/v1/me/player/currently-playing"
POLL_INTERVAL = 5
SIGN_IN_TIMEOUT = 300


def wait_for_authorization(client_id, verifier):
    state = secrets.token_urlsafe(32)
    sign_in_url = authorization_url(client_id, verifier, state, "user-read-currently-playing")
    code = None
    denied = False

    class CallbackHandler(BaseHTTPRequestHandler):
        timeout = 3

        def do_GET(self):
            nonlocal code, denied
            url = urlsplit(self.path)
            if url.path != CALLBACK_PATH:
                self.send_error(404)
                return

            query = parse_qs(url.query)
            if not query:
                self.send_error(400, "Open the Spotify sign-in link printed by Music App")
                return
            returned_state = query.get("state", [""])[0].encode("utf-8")
            if not hmac.compare_digest(returned_state, state.encode("ascii")):
                self.send_error(400, "Invalid Spotify sign-in state")
                return

            denied = "error" in query
            code = query.get("code", [None])[0] if not denied else None
            if not denied and not code:
                self.send_error(400, "Missing Spotify authorization code")
                return

            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(b"You can close this tab and return to Music App.")

        def log_message(self, format, *args):
            # The callback URL contains the authorization code.
            pass

    try:
        server = HTTPServer((CALLBACK_HOST, CALLBACK_PORT), CallbackHandler)
    except OSError as error:
        if error.errno in (errno.EPERM, errno.EACCES):
            raise RuntimeError("This environment blocks the local Spotify callback. Run Music App from macOS Terminal.") from error
        raise RuntimeError(f"Could not start the Spotify callback at {REDIRECT_URI}: {error.strerror}") from error

    with server:
        server.timeout = 1
        print("Keep this terminal open while you sign in to Spotify in your browser.", flush=True)
        print(f"Spotify sign-in link:\n{sign_in_url}", flush=True)
        try:
            webbrowser.open(sign_in_url)
        except webbrowser.Error:
            pass  # The sign-in link is also available in the terminal.

        deadline = time.monotonic() + SIGN_IN_TIMEOUT
        while code is None and not denied and time.monotonic() < deadline:
            server.handle_request()

    if denied:
        raise RuntimeError("Spotify sign-in was declined or could not be completed.")
    if code is None:
        raise RuntimeError(
            f"Spotify sign-in timed out. Check that {REDIRECT_URI} is registered, "
            "then run Music App again and open the new sign-in link."
        )
    return code


def describe_playback(playback):
    if not playback:
        return "Nothing is playing on Spotify."
    item = playback.get("item")
    if not item or item.get("type") not in ("track", "episode"):
        if playback.get("is_playing"):
            return "Spotify is playing something without available details."
        return "Nothing is playing on Spotify."

    if item["type"] == "episode":
        creator = (item.get("show") or {}).get("name")
    else:
        creator = ", ".join(artist["name"] for artist in item.get("artists", []))

    status = "Playing" if playback.get("is_playing") else "Paused"
    title = item["name"]
    if creator:
        title = f"{title} — {creator}"
    link = (item.get("external_urls") or {}).get("spotify")
    description = f"{status} on Spotify: {title}"
    return f"{description}\n{link}" if link else description


def monitor_playback(client_id, token):
    refresh_token = token["refresh_token"]
    expires_at = time.monotonic() + token["expires_in"] - 30
    last_description = None
    print("Connected to Spotify. Press Ctrl+C to stop.", flush=True)

    while True:
        try:
            if time.monotonic() >= expires_at:
                token = request_token(client_id, grant_type="refresh_token", refresh_token=refresh_token)
                refresh_token = token.get("refresh_token") or refresh_token
                expires_at = time.monotonic() + token["expires_in"] - 30

            request = Request(
                f"{PLAYBACK_URL}?additional_types=episode",
                headers={"Authorization": f"Bearer {token['access_token']}"},
            )
            description = describe_playback(request_json(request))
        except HTTPError as error:
            if error.code == 429:
                retry_after = error.headers.get("Retry-After", "")
                delay = max(POLL_INTERVAL, int(retry_after)) if retry_after.isdigit() else POLL_INTERVAL
                time.sleep(delay)
                continue
            if error.code < 500:
                raise
            description = "Spotify is temporarily unavailable. Retrying..."
        except (URLError, TimeoutError):
            description = "Could not reach Spotify. Retrying..."

        if description != last_description:
            print(description, flush=True)
            last_description = description
        time.sleep(POLL_INTERVAL)


def run_terminal():
    try:
        client_id = get_client_id()
        if not client_id and sys.stdin.isatty():
            print(f"Register {REDIRECT_URI} in your Spotify Developer Dashboard.")
            client_id = input("Spotify Client ID: ").strip()
        if not client_id:
            raise RuntimeError("Set SPOTIFY_CLIENT_ID to your Spotify app's Client ID.")

        verifier = secrets.token_urlsafe(64)
        code = wait_for_authorization(client_id, verifier)
        token = request_token(
            client_id,
            grant_type="authorization_code",
            code=code,
            redirect_uri=REDIRECT_URI,
            code_verifier=verifier,
        )
        monitor_playback(client_id, token)
    except (KeyboardInterrupt, EOFError):
        print("\nStopped.")
    except HTTPError as error:
        if error.code == 403:
            message = "Spotify denied access. Check the app owner's Premium subscription and app user access."
        elif error.code in (400, 401):
            message = "Spotify rejected the authorization. Check your Client ID and redirect URI, then sign in again."
        else:
            message = f"Spotify returned HTTP {error.code}. Try running the app again."
        print(message, file=sys.stderr)
        return 1
    except (URLError, TimeoutError):
        print("Could not reach Spotify. Check your connection and try again.", file=sys.stderr)
        return 1
    except RuntimeError as error:
        print(error, file=sys.stderr)
        return 1

    return 0


def main():
    parser = argparse.ArgumentParser(description="Music App's Spotify record player.")
    parser.add_argument("--terminal", action="store_true", help="Show playback in the terminal.")
    args = parser.parse_args()
    if args.terminal:
        return run_terminal()

    from record_player import run_player

    return run_player()


if __name__ == "__main__":
    sys.exit(main())
