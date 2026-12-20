"""Sign-in for the lab: accounts, sessions, and who may do what.

Off by default (local use on this Mac). With AUTH_MODE=on (the AWS deployment) every API call
needs a signed-in session, except /health and the sign-in routes themselves.

- Accounts live in `lab_users`, with passwords hashed by scrypt (Python's standard library:
  memory-hard, salted per account). Plain passwords are never stored or logged.
- A session is a cookie holding the username, an expiry and the account's session version,
  signed with HMAC-SHA256 under SESSION_SECRET. Changing a password or signing out everywhere
  bumps the version, which ends every older session at once.
- Each account maps to a persona. A non-admin account is pinned to it: `access.get_persona`
  returns the account's persona whatever the request asks for, so the persona switcher can't be
  used to read another persona's documents. Admins may switch personas for demos.
- Admin-only: anything that changes documents, labels, indexes, golden sets, caches or
  accounts, and the trace (Phoenix) and raw-data (Adminer) views behind Caddy.
- Five failed sign-ins for one account from one address in 15 minutes lock that pair out
  for 15 minutes.

    docker compose exec -T api python -m app.auth add <username> --persona hr [--admin]   # password on stdin
    docker compose exec -T api python -m app.auth set-password <username>                 # password on stdin
    docker compose exec api python -m app.auth list
    docker compose exec api python -m app.auth delete <username>
"""
from __future__ import annotations

import argparse
import base64
import contextvars
import hashlib
import hmac
import json
import os
import secrets
import sys
import time
from collections import defaultdict, deque
from dataclasses import dataclass
from http.cookies import SimpleCookie

import psycopg

from .config import SETTINGS

AUTH_ON = os.environ.get("AUTH_MODE", "off").lower() in ("on", "1", "true")
COOKIE = "lab_session"
SESSION_HOURS = 12
SECURE_COOKIE = os.environ.get("AUTH_COOKIE_SECURE", "0").lower() in ("1", "true", "on")
_SECRET = (os.environ.get("SESSION_SECRET") or "").encode()
if AUTH_ON and len(_SECRET) < 32:
    raise RuntimeError("AUTH_MODE=on needs SESSION_SECRET (32+ characters) in .env")

# Routes anyone may call, signed in or not.
PUBLIC = {"/health", "/auth/login", "/auth/logout", "/auth/me"}
# Non-GET calls under these prefixes change shared state: admins only.
ADMIN_WRITE_PREFIXES = ("/documents", "/indexes", "/ingest", "/graph/build", "/golden-sets",
                        "/guard/cache", "/guard/forget", "/guard/poison", "/scale/bluegreen",
                        "/scale/loadtest", "/experiments", "/auth/users")
ADMIN_READ_PREFIXES = ("/auth/users", "/auth/check")

MAX_FAILURES, WINDOW_S = 5, 15 * 60


@dataclass(frozen=True)
class User:
    username: str
    persona: str
    is_admin: bool

    def as_dict(self) -> dict:
        return {"username": self.username, "persona": self.persona, "is_admin": self.is_admin}


current_user: contextvars.ContextVar[User | None] = contextvars.ContextVar("current_user", default=None)


def pinned_persona() -> str | None:
    """The persona every query in this request must run as, or None when the caller may choose."""
    u = current_user.get()
    return u.persona if u and not u.is_admin else None


# ---------------------------------------------------------------- storage

def init(conn) -> None:
    conn.execute("""
        CREATE TABLE IF NOT EXISTS lab_users (
            username TEXT PRIMARY KEY CHECK (username = lower(username) AND username ~ '^[a-z0-9._-]{2,40}$'),
            password_hash TEXT NOT NULL,
            persona TEXT NOT NULL,
            is_admin BOOLEAN NOT NULL DEFAULT false,
            session_version INT NOT NULL DEFAULT 1,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            last_login TIMESTAMPTZ
        )""")
    # The raw-data viewer may read every table but this one.
    conn.execute("""DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'lab_viewer') THEN
            REVOKE ALL ON lab_users FROM lab_viewer; END IF; END $$""")


def _connect():
    return psycopg.connect(SETTINGS.database_url, autocommit=True)


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    n, r, p = 2 ** 14, 8, 1
    h = hashlib.scrypt(password.encode(), salt=salt, n=n, r=r, p=p, dklen=32)
    return f"scrypt${n}${r}${p}${base64.b64encode(salt).decode()}${base64.b64encode(h).decode()}"


def check_password(password: str, stored: str) -> bool:
    try:
        _, n, r, p, salt, h = stored.split("$")
        got = hashlib.scrypt(password.encode(), salt=base64.b64decode(salt), n=int(n), r=int(r), p=int(p),
                             dklen=len(base64.b64decode(h)))
        return hmac.compare_digest(got, base64.b64decode(h))
    except Exception:
        return False


def _check_new(username: str, password: str, persona: str) -> None:
    from .access import personas
    if len(password) < 10:
        raise ValueError("passwords need at least 10 characters")
    if persona not in personas():
        raise ValueError(f"unknown persona {persona!r}; choose from {sorted(personas())}")


def add_user(conn, username: str, password: str, persona: str, is_admin: bool = False) -> None:
    username = username.strip().lower()
    _check_new(username, password, persona)
    conn.execute("""INSERT INTO lab_users (username, password_hash, persona, is_admin) VALUES (%s, %s, %s, %s)
                    ON CONFLICT (username) DO UPDATE SET password_hash = EXCLUDED.password_hash,
                      persona = EXCLUDED.persona, is_admin = EXCLUDED.is_admin,
                      session_version = lab_users.session_version + 1""",
                 (username, hash_password(password), persona, is_admin))


def set_password(conn, username: str, password: str) -> bool:
    if len(password) < 10:
        raise ValueError("passwords need at least 10 characters")
    return conn.execute("""UPDATE lab_users SET password_hash = %s, session_version = session_version + 1
                           WHERE username = %s""", (hash_password(password), username.lower())).rowcount > 0


def list_users(conn) -> list[dict]:
    rows = conn.execute("""SELECT username, persona, is_admin, created_at, last_login FROM lab_users
                           ORDER BY is_admin DESC, username""").fetchall()
    return [{"username": u, "persona": p, "is_admin": a, "created_at": c.isoformat(),
             "last_login": l.isoformat() if l else None} for u, p, a, c, l in rows]


def delete_user(conn, username: str) -> bool:
    return conn.execute("DELETE FROM lab_users WHERE username = %s", (username.lower(),)).rowcount > 0


# ---------------------------------------------------------------- sessions

def _sign(payload: bytes) -> str:
    return base64.urlsafe_b64encode(hmac.new(_SECRET, payload, hashlib.sha256).digest()).decode().rstrip("=")


def make_session(username: str, version: int) -> str:
    payload = base64.urlsafe_b64encode(json.dumps(
        {"u": username, "v": version, "exp": int(time.time()) + SESSION_HOURS * 3600}).encode()).decode()
    return f"{payload}.{_sign(payload.encode())}"


def read_session(token: str | None) -> User | None:
    if not token or "." not in token:
        return None
    payload, sig = token.rsplit(".", 1)
    if not hmac.compare_digest(sig, _sign(payload.encode())):
        return None
    try:
        data = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    except Exception:
        return None
    if data.get("exp", 0) < time.time():
        return None
    with _connect() as conn:
        row = conn.execute("SELECT persona, is_admin, session_version FROM lab_users WHERE username = %s",
                           (data.get("u"),)).fetchone()
    if not row or row[2] != data.get("v"):
        return None  # account deleted, password changed, or signed out everywhere
    return User(data["u"], row[0], row[1])


def session_cookie(token: str, max_age: int) -> str:
    parts = [f"{COOKIE}={token}", "Path=/", "HttpOnly", "SameSite=Lax", f"Max-Age={max_age}"]
    if SECURE_COOKIE:
        parts.append("Secure")
    return "; ".join(parts)


# ---------------------------------------------------------------- sign-in throttle

_failures: dict[tuple[str, str], deque] = defaultdict(deque)


def locked_out(ip: str, username: str) -> bool:
    q = _failures[(ip, username)]
    while q and q[0] < time.time() - WINDOW_S:
        q.popleft()
    return len(q) >= MAX_FAILURES


def record_failure(ip: str, username: str) -> None:
    _failures[(ip, username)].append(time.time())


def clear_failures(ip: str, username: str) -> None:
    _failures.pop((ip, username), None)


def login(username: str, password: str, ip: str) -> tuple[User, str]:
    """Check a password. Raises PermissionError (wrong) or TimeoutError (locked out)."""
    username = (username or "").strip().lower()
    if locked_out(ip, username):
        raise TimeoutError("Too many failed sign-ins. Try again in 15 minutes.")
    with _connect() as conn:
        row = conn.execute("SELECT password_hash, persona, is_admin, session_version FROM lab_users WHERE username = %s",
                           (username,)).fetchone()
        # Hash even for an unknown account, so timing doesn't reveal which usernames exist.
        ok = check_password(password or "", row[0] if row else hash_password("x" * 12))
        if not (row and ok):
            record_failure(ip, username)
            raise PermissionError("Wrong username or password.")
        conn.execute("UPDATE lab_users SET last_login = now() WHERE username = %s", (username,))
    clear_failures(ip, username)
    return User(username, row[1], row[2]), make_session(username, row[3])


def sign_out_everywhere(username: str) -> None:
    with _connect() as conn:
        conn.execute("UPDATE lab_users SET session_version = session_version + 1 WHERE username = %s", (username,))


# ---------------------------------------------------------------- middleware

def client_ip(scope) -> str:
    for k, v in scope.get("headers", []):
        if k == b"x-forwarded-for":  # set by Caddy, the only way in on AWS
            return v.decode().split(",")[0].strip()
    return (scope.get("client") or ("?",))[0]


def _cookie(scope) -> str | None:
    for k, v in scope.get("headers", []):
        if k == b"cookie":
            c = SimpleCookie()
            c.load(v.decode())
            if COOKIE in c:
                return c[COOKIE].value
    return None


class AuthMiddleware:
    """Pure ASGI, so the signed-in user (a context variable) reaches every handler, streamed
    answers and background jobs included."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or not AUTH_ON or scope["method"] == "OPTIONS" or scope["path"] in PUBLIC:
            return await self.app(scope, receive, send)
        user = read_session(_cookie(scope))
        path, method = scope["path"], scope["method"]
        if user is None:
            return await _deny(send, 401, "Sign in to use the lab.")
        admin_only = path.startswith(ADMIN_READ_PREFIXES) or (method != "GET" and path.startswith(ADMIN_WRITE_PREFIXES))
        if admin_only and not user.is_admin:
            return await _deny(send, 403, f"Only an admin can do this. You are signed in as {user.username}.")
        token = current_user.set(user)
        try:
            await self.app(scope, receive, send)
        finally:
            current_user.reset(token)


async def _deny(send, status: int, detail: str):
    body = json.dumps({"detail": detail}).encode()
    await send({"type": "http.response.start", "status": status,
                "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]})
    await send({"type": "http.response.body", "body": body})


# ---------------------------------------------------------------- command line

def _main():
    ap = argparse.ArgumentParser(prog="python -m app.auth", description="Manage lab sign-in accounts.")
    sub = ap.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("add", help="add or replace an account; reads the password from stdin")
    a.add_argument("username")
    a.add_argument("--persona", required=True)
    a.add_argument("--admin", action="store_true")
    a.add_argument("--if-missing", action="store_true", help="leave an existing account as it is")
    s = sub.add_parser("set-password", help="reads the new password from stdin; ends that account's sessions")
    s.add_argument("username")
    d = sub.add_parser("delete")
    d.add_argument("username")
    sub.add_parser("list")
    args = ap.parse_args()
    with _connect() as conn:
        init(conn)
        if args.cmd == "list":
            for u in list_users(conn):
                print(f"{u['username']:<14} {u['persona']:<12} {'admin' if u['is_admin'] else '':<6} last sign-in {u['last_login'] or 'never'}")
        elif args.cmd == "delete":
            print("deleted" if delete_user(conn, args.username) else "no such account")
        else:
            password = sys.stdin.readline().rstrip("\n")
            if args.cmd == "add" and args.if_missing and conn.execute(
                    "SELECT 1 FROM lab_users WHERE username = %s", (args.username.lower(),)).fetchone():
                print(f"account {args.username.lower()} exists; left as it is")
            elif args.cmd == "add":
                add_user(conn, args.username, password, args.persona, args.admin)
                print(f"account {args.username.lower()} ready ({args.persona}{', admin' if args.admin else ''})")
            else:
                print("password changed" if set_password(conn, args.username, password) else "no such account")


if __name__ == "__main__":
    _main()
