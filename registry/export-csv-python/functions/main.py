import asyncio
import logging
import os
import re
import uuid
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import urlsplit

import boto3
import jwt
from botocore.config import Config
from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse
from psycopg import AsyncConnection, sql
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool
from starlette.exceptions import HTTPException

# The table to export. USER_COLUMN holds the Neon Auth user id, which is the JWT sub claim.
# Every query filters on it, so a user only ever reads their own rows.
TABLE = "orders"
USER_COLUMN = "user_id"
# KEY_COLUMN orders the pages and must be an integer column such as bigserial.
KEY_COLUMN = "id"
COLUMNS = ["id", "created_at", "status", "total_cents"]

# Exports up to this many rows come back as CSV in the response. Larger ones are written to the
# bucket and returned as a link. MAX_EXPORT_ROWS caps how much one request can build.
INLINE_MAX_ROWS = 5000
MAX_EXPORT_ROWS = 500_000
PAGE_SIZE = 1000

BUCKET = "exports"
LINK_TTL_SECONDS = 3600
# Each user can export this many times a day (UTC). Anyone who can sign up can call /export.
DAILY_EXPORTS_PER_USER = 20

log = logging.getLogger("export-csv")

pool = AsyncConnectionPool(
    os.environ.get("DATABASE_URL", ""),
    max_size=5,
    open=False,
    kwargs={"row_factory": dict_row},
)

_usage_ready = False
_usage_lock = asyncio.Lock()


async def use_daily_limit(user_id: str) -> bool:
    global _usage_ready
    async with pool.connection() as conn:
        if not _usage_ready:
            async with _usage_lock:
                if not _usage_ready:
                    async with conn.transaction():
                        await conn.execute("SELECT pg_advisory_xact_lock(hashtext('export-csv:schema'))")
                        await conn.execute(
                            """CREATE TABLE IF NOT EXISTS export_usage (
                                user_id text NOT NULL,
                                day date NOT NULL DEFAULT current_date,
                                requests integer NOT NULL,
                                PRIMARY KEY (user_id, day)
                            )"""
                        )
                    _usage_ready = True
        cur = await conn.execute(
            """INSERT INTO export_usage (user_id, day, requests) VALUES (%s, current_date, 1)
               ON CONFLICT (user_id, day) DO UPDATE SET requests = export_usage.requests + 1
               RETURNING requests""",
            (user_id,),
        )
        row = await cur.fetchone()
    return row["requests"] <= DAILY_EXPORTS_PER_USER


_s3 = None
_jwks: tuple[str, jwt.PyJWKClient] | None = None


def s3():
    """Neon injects AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_ENDPOINT_URL_S3, and AWS_REGION."""
    global _s3
    if _s3 is None:
        _s3 = boto3.client(
            "s3",
            config=Config(
                # Presigned links must use SigV4; boto3 defaults to SigV2 for them.
                signature_version="s3v4",
                s3={"addressing_style": "path"},
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
            ),
        )
    return _s3


def auth_config() -> tuple[str, str] | None:
    base = os.environ.get("NEON_AUTH_BASE_URL")
    jwks_url = os.environ.get("NEON_AUTH_JWKS_URL")
    if not base or not jwks_url:
        return None
    parts = urlsplit(base)
    return f"{parts.scheme}://{parts.netloc}", jwks_url


def verify_token(token: str, issuer: str, jwks_url: str) -> str | None:
    global _jwks
    if _jwks is None or _jwks[0] != jwks_url:
        _jwks = (jwks_url, jwt.PyJWKClient(jwks_url))
    try:
        key = _jwks[1].get_signing_key_from_jwt(token)
        claims = jwt.decode(token, key, algorithms=["EdDSA"], issuer=issuer, audience=issuer)
    except jwt.PyJWTError:
        return None
    sub = claims.get("sub")
    return sub if isinstance(sub, str) and sub else None


async def user_id_from(authorization: str | None) -> str | None:
    match = re.match(r"^Bearer\s+(.+)$", authorization or "", re.IGNORECASE)
    config = auth_config()
    if not match or not config:
        return None
    # The JWKS fetch is a blocking HTTP call, so run it off the event loop.
    return await asyncio.to_thread(verify_token, match.group(1).strip(), *config)


def csv_cell(value: Any) -> str:
    """Text that starts with a formula character gets a leading apostrophe, so spreadsheet
    programs show it as text instead of running it."""
    if value is None:
        return ""
    if isinstance(value, datetime):
        text = value.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    else:
        text = str(value)
    if isinstance(value, str) and re.match(r"^[=+\-@\t\r]", text):
        text = f"'{text}"
    if re.search(r'[",\r\n]', text):
        text = '"' + text.replace('"', '""') + '"'
    return text


HEADER = ",".join(COLUMNS) + "\n"


def ident(name: str) -> sql.Identifier:
    return sql.Identifier(name)


async def build_csv(conn: AsyncConnection, user_id: str, total: int) -> str:
    query = sql.SQL(
        """SELECT {columns} FROM {table}
           WHERE {user} = %s AND (%s::bigint IS NULL OR {key} > %s::bigint)
           ORDER BY {key}
           LIMIT %s"""
    ).format(
        columns=sql.SQL(", ").join(map(ident, COLUMNS)),
        table=ident(TABLE),
        user=ident(USER_COLUMN),
        key=ident(KEY_COLUMN),
    )
    parts = [HEADER]
    after_key = None
    fetched = 0
    while fetched < total:
        cur = await conn.execute(query, (user_id, after_key, after_key, PAGE_SIZE))
        page = await cur.fetchall()
        if not page:
            break
        parts.extend(",".join(csv_cell(row[c]) for c in COLUMNS) + "\n" for row in page)
        fetched += len(page)
        after_key = page[-1][KEY_COLUMN]
    return "".join(parts)


def delete_expired_exports(prefix: str) -> None:
    cutoff = datetime.now(UTC) - timedelta(seconds=LINK_TTL_SECONDS)
    listed = s3().list_objects_v2(Bucket=BUCKET, Prefix=prefix)
    expired = [{"Key": o["Key"]} for o in listed.get("Contents", []) if o["LastModified"] < cutoff]
    if expired:
        s3().delete_objects(Bucket=BUCKET, Delete={"Objects": expired})


def upload_export(user_id: str, csv: str) -> dict[str, Any]:
    safe_user = re.sub(r"[^A-Za-z0-9_-]", "", user_id)
    key = f"{safe_user}/{uuid.uuid4()}.csv"
    try:
        delete_expired_exports(f"{safe_user}/")
    except Exception:
        log.exception("[export-csv] could not delete expired exports")
    s3().put_object(Bucket=BUCKET, Key=key, Body=csv.encode(), ContentType="text/csv")
    download_url = s3().generate_presigned_url(
        "get_object",
        Params={
            "Bucket": BUCKET,
            "Key": key,
            "ResponseContentDisposition": f'attachment; filename="{TABLE}.csv"',
        },
        ExpiresIn=LINK_TTL_SECONDS,
    )
    return {"key": key, "downloadUrl": download_url, "expiresIn": LINK_TTL_SECONDS}


@asynccontextmanager
async def lifespan(app: FastAPI):
    await pool.open()
    yield
    await pool.close()


app = FastAPI(lifespan=lifespan)


def error(message: str, status: int, headers: dict[str, str] | None = None) -> JSONResponse:
    return JSONResponse({"error": message}, status_code=status, headers=headers)


@app.exception_handler(HTTPException)
async def http_error(request: Request, exc: HTTPException):
    if exc.status_code == 405:
        return error("Use GET", 405, {"allow": "GET"})
    return error("Not found" if exc.status_code == 404 else exc.detail, exc.status_code)


@app.exception_handler(Exception)
async def unexpected(request: Request, exc: Exception):
    log.exception("[export-csv] failed")
    return error("The export is unavailable", 503)


@app.get("/")
async def describe():
    return {
        "name": "Export a user's rows as CSV",
        "table": TABLE,
        "columns": COLUMNS,
        "auth": "enabled" if auth_config() else "not enabled",
        "routes": ["GET /export   the signed-in user's rows as CSV (Bearer token)"],
    }


@app.get("/export")
async def export(request: Request):
    if not auth_config():
        return error("Managed Better Auth isn't set up. Run neon config add auth, then neon deploy.", 503)
    user_id = await user_id_from(request.headers.get("authorization"))
    if not user_id:
        return error(
            "Send a Managed Better Auth token as Authorization: Bearer <token>",
            401,
            {"www-authenticate": "Bearer"},
        )

    if not await use_daily_limit(user_id):
        return error(f"Daily limit of {DAILY_EXPORTS_PER_USER} exports reached. Try again tomorrow.", 429)

    # One repeatable-read snapshot, so the count and every page see the same rows.
    async with pool.connection() as conn, conn.transaction():
        await conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        cur = await conn.execute(
            sql.SQL("SELECT count(*)::int AS total FROM {table} WHERE {user} = %s").format(
                table=ident(TABLE), user=ident(USER_COLUMN)
            ),
            (user_id,),
        )
        total = (await cur.fetchone())["total"]
        if total > MAX_EXPORT_ROWS:
            return error(f"This export has {total} rows, more than the {MAX_EXPORT_ROWS} limit", 413)
        csv = await build_csv(conn, user_id, total)

    if total <= INLINE_MAX_ROWS:
        return Response(
            csv,
            media_type="text/csv; charset=utf-8",
            headers={"content-disposition": f'attachment; filename="{TABLE}.csv"'},
        )

    try:
        link = await asyncio.to_thread(upload_export, user_id, csv)
    except Exception:
        log.exception("[export-csv] could not write the export")
        return error("Could not write the export to storage", 502)
    return {"rows": total, "format": "csv", **link}
