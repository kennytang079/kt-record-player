import base64
import hashlib
import json
import os
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import Request, urlopen


CLIENT_ID_FILE = Path(__file__).with_name(".spotify-client-id")
CALLBACK_HOST = "127.0.0.1"
CALLBACK_PORT = 8888
CALLBACK_PATH = "/callback"
APP_URL = f"http://{CALLBACK_HOST}:{CALLBACK_PORT}"
REDIRECT_URI = f"{APP_URL}{CALLBACK_PATH}"
AUTHORIZE_URL = "https://accounts.spotify.com/authorize"
TOKEN_URL = "https://accounts.spotify.com/api/token"


def get_client_id():
    client_id = os.environ.get("SPOTIFY_CLIENT_ID", "").strip()
    if not client_id and CLIENT_ID_FILE.is_file():
        return CLIENT_ID_FILE.read_text(encoding="utf-8").strip()
    return client_id


def authorization_url(client_id, verifier, state, scope, *, redirect_uri=REDIRECT_URI):
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    params = {
        "client_id": client_id,
        "response_type": "code",
        "redirect_uri": redirect_uri,
        "scope": scope,
        "state": state,
        "code_challenge_method": "S256",
        "code_challenge": challenge,
    }
    return f"{AUTHORIZE_URL}?{urlencode(params)}"


def request_json(request):
    with urlopen(request, timeout=10) as response:
        if response.status == 204:
            return None
        return json.load(response)


def request_token(client_id, **form):
    request = Request(TOKEN_URL, data=urlencode({"client_id": client_id, **form}).encode("ascii"))
    return request_json(request)
