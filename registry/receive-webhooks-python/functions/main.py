import asyncio
import hashlib
import hmac
import json
import logging
import os
from base64 import b64encode
from contextlib import asynccontextmanager
from typing import Literal

from fastapi import BackgroundTasks, FastAPI, Request
from fastapi.responses import JSONResponse
from psycopg import AsyncConnection
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool
from starlette.exceptions import HTTPException

# Sender settings. These match GitHub. For another sender, change them here.
# Shopify, for example: "x-shopify-hmac-sha256", no prefix, "base64".
SIGNATURE_HEADER = "x-hub-signature-256"  # sha256=<hex HMAC-SHA256 of the raw body>
SIGNATURE_PREFIX = "sha256="
SIGNATURE_ENCODING: Literal["hex", "base64"] = "hex"
DELIVERY_ID_HEADER = "x-github-delivery"  # same value on every retry of one delivery
EVENT_TYPE_HEADER = "x-github-event"
MAX_BODY_BYTES = 1_000_000
MAX_REPLAY_BODY_BYTES = 10_000
REPLAY_BATCH_SIZE = 50
PROCESSING_LEASE = "15 minutes"
REPLAY_HINT = 'Send {"deliveryId": "..."} or {"pending": true}'

log = logging.getLogger("receive-webhooks")
logging.basicConfig(level=logging.INFO)

pool = AsyncConnectionPool(
    os.environ.get("DATABASE_URL", ""),
    max_size=5,
    open=False,
    kwargs={"row_factory": dict_row},
)

_schema_ready = False
_schema_lock = asyncio.Lock()


async def ensure_schema() -> None:
    global _schema_ready
    if _schema_ready:
        return
    async with _schema_lock:
        if _schema_ready:
            return
        async with pool.connection() as conn, conn.transaction():
            await conn.execute("SELECT pg_advisory_xact_lock(hashtext('webhook_schema'))")
            await conn.execute(
                """CREATE TABLE IF NOT EXISTS webhook_events (
                    delivery_id text PRIMARY KEY,
                    event_type text,
                    payload jsonb NOT NULL,
                    body_hash text NOT NULL UNIQUE,
                    received_at timestamptz NOT NULL DEFAULT now(),
                    processed_at timestamptz,
                    locked_until timestamptz,
                    attempts integer NOT NULL DEFAULT 0,
                    last_error text
                )"""
            )
        _schema_ready = True


@asynccontextmanager
async def lifespan(app: FastAPI):
    await pool.open()
    yield
    await pool.close()


app = FastAPI(lifespan=lifespan)


class BodyTooLarge(Exception):
    pass


def error(message: str, status: int, headers: dict[str, str] | None = None) -> JSONResponse:
    return JSONResponse({"error": message}, status_code=status, headers=headers)


@app.exception_handler(HTTPException)
async def http_error(request: Request, exc: HTTPException):
    return error(exc.detail, exc.status_code, exc.headers)


async def read_limited(request: Request, limit: int) -> bytes:
    """Read the raw body, stopping as soon as it passes the limit."""
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > limit:
        raise BodyTooLarge
    body = bytearray()
    async for chunk in request.stream():
        body += chunk
        if len(body) > limit:
            raise BodyTooLarge
    return bytes(body)


def signature_matches(raw_body: bytes, header: str | None, secret: str) -> bool:
    if not header or not header.startswith(SIGNATURE_PREFIX):
        return False
    digest = hmac.new(secret.encode(), raw_body, hashlib.sha256).digest()
    encoded = digest.hex() if SIGNATURE_ENCODING == "hex" else b64encode(digest).decode()
    return hmac.compare_digest(header.encode(), f"{SIGNATURE_PREFIX}{encoded}".encode())


def is_authorized(header: str | None, expected: str) -> bool:
    if not header or not header.startswith("Bearer "):
        return False
    return hmac.compare_digest(header[len("Bearer ") :].encode(), expected.encode())


async def handle_event(event_type: str | None, payload: object) -> None:
    # Put your processing here. It runs after the response, so it can take its time.
    log.info("[receive-webhooks] handled %s", event_type or "event")


Outcome = Literal["processed", "in_progress", "not_found"]


async def process_event(delivery_id: str) -> Outcome:
    async with pool.connection() as conn:
        cur = await conn.execute(
            """UPDATE webhook_events
               SET locked_until = now() + %s::interval, attempts = attempts + 1
               WHERE delivery_id = %s AND (locked_until IS NULL OR locked_until < now())
               RETURNING event_type, payload""",
            (PROCESSING_LEASE, delivery_id),
        )
        row = await cur.fetchone()
        if row is None:
            cur = await conn.execute("SELECT 1 FROM webhook_events WHERE delivery_id = %s", (delivery_id,))
            return "in_progress" if await cur.fetchone() else "not_found"

    try:
        await handle_event(row["event_type"], row["payload"])
    except Exception as exc:
        await mark(delivery_id, error=str(exc)[:1000])
        raise
    await mark(delivery_id)
    return "processed"


async def mark(delivery_id: str, error: str | None = None) -> None:
    async with pool.connection() as conn:
        if error is None:
            await conn.execute(
                """UPDATE webhook_events
                   SET processed_at = now(), locked_until = NULL, last_error = NULL
                   WHERE delivery_id = %s""",
                (delivery_id,),
            )
        else:
            await conn.execute(
                "UPDATE webhook_events SET locked_until = NULL, last_error = %s WHERE delivery_id = %s",
                (error, delivery_id),
            )


async def process_in_background(delivery_id: str) -> None:
    try:
        await process_event(delivery_id)
    except Exception:
        log.exception("[receive-webhooks] processing failed")


@app.get("/")
async def describe():
    return {
        "name": "Receive webhooks and store them in Postgres",
        "routes": [
            "POST /webhook (signed by the sender)",
            'POST /replay (Authorization: Bearer <WEBHOOK_REPLAY_TOKEN>, body {"deliveryId"} or {"pending": true})',
        ],
    }


@app.post("/webhook")
async def webhook(request: Request, background: BackgroundTasks):
    secret = os.environ.get("WEBHOOK_SECRET", "")
    if not secret:
        return error("Webhook secret is not configured", 503)
    try:
        raw_body = await read_limited(request, MAX_BODY_BYTES)
    except BodyTooLarge:
        return error(f"Body must be at most {MAX_BODY_BYTES} bytes", 413)

    if not signature_matches(raw_body, request.headers.get(SIGNATURE_HEADER), secret):
        return error("Invalid signature", 401)

    try:
        text = raw_body.decode()
        json.loads(text)
    except ValueError:
        return error("Body must be JSON", 400)

    body_hash = hashlib.sha256(raw_body).hexdigest()
    delivery_id = request.headers.get(DELIVERY_ID_HEADER) or body_hash
    event_type = request.headers.get(EVENT_TYPE_HEADER)

    await ensure_schema()
    async with pool.connection() as conn:
        cur = await conn.execute(
            """INSERT INTO webhook_events (delivery_id, event_type, payload, body_hash)
               VALUES (%s, %s, %s::jsonb, %s)
               ON CONFLICT DO NOTHING
               RETURNING delivery_id""",
            (delivery_id, event_type, text, body_hash),
        )
        inserted = await cur.fetchone() is not None

    if inserted:
        # BackgroundTasks run after the response, and Neon keeps them alive.
        background.add_task(process_in_background, delivery_id)

    return {"received": True, "duplicate": not inserted}


@app.post("/replay")
async def replay(request: Request):
    token = os.environ.get("WEBHOOK_REPLAY_TOKEN", "")
    if len(token) < 32:
        return error("Replay is not configured", 503)
    if not is_authorized(request.headers.get("authorization"), token):
        return error("Unauthorized", 401)
    try:
        raw_body = await read_limited(request, MAX_REPLAY_BODY_BYTES)
    except BodyTooLarge:
        return error(f"Body must be at most {MAX_REPLAY_BODY_BYTES} bytes", 413)

    try:
        body = json.loads(raw_body)
    except ValueError:
        return error(REPLAY_HINT, 400)
    by_id = isinstance(body, dict) and isinstance(body.get("deliveryId"), str)
    pending = isinstance(body, dict) and body.get("pending") is True
    if not by_id and not pending:
        return error(REPLAY_HINT, 400)

    await ensure_schema()
    async with pool.connection() as conn:
        if by_id:
            delivery_ids = [body["deliveryId"]]
            cur = await conn.execute("SELECT 1 FROM webhook_events WHERE delivery_id = %s", (body["deliveryId"],))
            if await cur.fetchone() is None:
                return error("No stored event has that deliveryId", 404)
        else:
            cur = await conn.execute(
                """SELECT delivery_id FROM webhook_events
                   WHERE processed_at IS NULL AND (locked_until IS NULL OR locked_until < now())
                   ORDER BY received_at
                   LIMIT %s""",
                (REPLAY_BATCH_SIZE,),
            )
            delivery_ids = [row["delivery_id"] for row in await cur.fetchall()]

    results = []
    for delivery_id in delivery_ids:
        try:
            results.append({"deliveryId": delivery_id, "status": await process_event(delivery_id)})
        except Exception as exc:
            results.append({"deliveryId": delivery_id, "status": "failed", "error": str(exc)})
    return {"replayed": len(results), "results": results}


@app.exception_handler(Exception)
async def unexpected(request: Request, exc: Exception):
    log.exception("[receive-webhooks] request failed")
    return error("Webhook store unavailable", 503)
