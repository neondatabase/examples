import asyncio
import ipaddress
import json
import logging
import os
import re
import socket
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import urljoin, urlsplit

import aiohttp
import jwt
from aiohttp.abc import AbstractResolver, ResolveResult
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from lxml import html as lxml_html
from markdownify import markdownify
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool
from readability import Document
from starlette.exceptions import HTTPException

MAX_BODY_BYTES = 128 * 1024
MAX_URL_CHARS = 2_048
MAX_PAGE_BYTES = 2 * 1024 * 1024
MAX_REDIRECTS = 5
MIN_ARTICLE_CHARS = 200
FETCH_TIMEOUT_SECONDS = 10
# Sites such as Wikipedia reject crawlers whose User-Agent has no contact URL. Put your own app's
# URL here.
USER_AGENT = "Mozilla/5.0 (compatible; NeonFunctionScrape/1.0; +https://neon.com)"
ALLOWED_PORTS = {None, 80, 443}
DAILY_SCRAPES_PER_USER = 100
MAX_SAVED_PAGES_PER_USER = 500
BODY_ERROR = "Send a JSON object body with url"

log = logging.getLogger("scrape-web-page")

# Addresses a public fetch must never reach: loopback, private networks, link-local
# (including cloud metadata at 169.254.169.254), and other reserved ranges.
BLOCKED = [
    ipaddress.ip_network(net)
    for net in (
        "0.0.0.0/8",
        "10.0.0.0/8",
        "100.64.0.0/10",
        "127.0.0.0/8",
        "169.254.0.0/16",
        "172.16.0.0/12",
        "192.0.0.0/24",
        "192.168.0.0/16",
        "198.18.0.0/15",
        "224.0.0.0/4",
        "240.0.0.0/4",
        "::/96",  # unspecified, loopback, and IPv4-compatible (::a.b.c.d)
        "64:ff9b::/96",  # NAT64, which can reach IPv4 addresses
        "64:ff9b:1::/48",  # local-use NAT64
        "100::/64",  # discard
        "2001::/32",  # Teredo
        "2001:db8::/32",  # documentation
        "2002::/16",  # 6to4, which can carry any IPv4 address
        "fc00::/7",  # unique local
        "fe80::/10",  # link-local
        "ff00::/8",  # multicast
    )
]


def is_blocked_address(address: str) -> bool:
    ip = ipaddress.ip_address(address.split("%")[0])
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    elif isinstance(ip, ipaddress.IPv6Address) and str(ip).startswith("::ffff:"):
        return True
    return any(ip.version == net.version and ip in net for net in BLOCKED)


class ScrapeError(Exception):
    def __init__(self, message: str, status: int):
        super().__init__(message)
        self.status = status


class BlockedAddressError(OSError):
    pass


class PublicOnlyResolver(AbstractResolver):
    """Checks every address DNS returns for the exact connection aiohttp opens, so a DNS answer
    that changes after the first check still can't reach a private address."""

    async def resolve(self, host: str, port: int = 0, family: int = socket.AF_INET) -> list[ResolveResult]:
        infos = await asyncio.get_running_loop().getaddrinfo(
            host, port, type=socket.SOCK_STREAM, family=socket.AF_UNSPEC
        )
        if not infos or any(is_blocked_address(info[4][0]) for info in infos):
            raise BlockedAddressError("url must point at a public address")
        return [
            {
                "hostname": host,
                "host": info[4][0],
                "port": info[4][1],
                "family": info[0],
                "proto": info[2],
                "flags": socket.AI_NUMERICHOST,
            }
            for info in infos
        ]

    async def close(self) -> None:
        pass


async def check_public_url(url: str) -> str | None:
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https"):
        return "url must use http or https"
    if parts.username or parts.password:
        return "url must not contain credentials"
    try:
        port = parts.port
    except ValueError:
        return "url is not a valid URL"
    if port not in ALLOWED_PORTS:
        return "url must use port 80 or 443"
    host = (parts.hostname or "").rstrip(".")
    if not host or host == "localhost" or host.endswith(".localhost"):
        return "url must point at a public address"
    try:
        addresses = [str(ipaddress.ip_address(host))]
    except ValueError:
        try:
            infos = await asyncio.get_running_loop().getaddrinfo(host, port or 443, type=socket.SOCK_STREAM)
        except OSError:
            return "url host could not be resolved"
        addresses = [info[4][0] for info in infos]
    if not addresses or any(is_blocked_address(a) for a in addresses):
        return "url must point at a public address"
    return None


http: aiohttp.ClientSession | None = None
pool = AsyncConnectionPool(
    os.environ.get("DATABASE_URL", ""),
    max_size=5,
    open=False,
    kwargs={"row_factory": dict_row},
)


@asynccontextmanager
async def lifespan(app: FastAPI):
    global http
    await pool.open()
    http = aiohttp.ClientSession(
        connector=aiohttp.TCPConnector(resolver=PublicOnlyResolver()),
        headers={"user-agent": USER_AGENT, "accept": "text/html,application/xhtml+xml"},
    )
    yield
    await http.close()
    await pool.close()


app = FastAPI(lifespan=lifespan)


async def fetch_page(start: str, deadline: float) -> tuple[bytes, str, str]:
    """Follow up to MAX_REDIRECTS redirects, checking every hop, and return the body,
    content type, and final URL."""
    loop = asyncio.get_running_loop()
    current = start
    for _ in range(MAX_REDIRECTS + 1):
        problem = await check_public_url(current)
        if problem:
            raise ScrapeError(problem, 400)
        remaining = deadline - loop.time()
        if remaining <= 0:
            raise TimeoutError
        try:
            async with http.get(
                current, allow_redirects=False, timeout=aiohttp.ClientTimeout(total=remaining)
            ) as response:
                if 300 <= response.status < 400:
                    location = response.headers.get("location")
                    if not location:
                        raise ScrapeError("The page redirected without a location", 502)
                    current = urljoin(current, location)
                    continue
                if response.status >= 400:
                    raise ScrapeError(f"The page responded with {response.status}", 502)
                content_type = response.headers.get("content-type", "")
                if not re.search(r"text/html|application/xhtml\+xml", content_type, re.I):
                    raise ScrapeError("The URL is not an HTML page", 422)
                body = bytearray()
                async for chunk in response.content.iter_chunked(64 * 1024):
                    body += chunk
                    if len(body) > MAX_PAGE_BYTES:
                        raise ScrapeError("The page is larger than 2 MB", 502)
                return bytes(body), content_type, current
        except aiohttp.ClientConnectorError as exc:
            if isinstance(exc.os_error, BlockedAddressError) or isinstance(exc.__cause__, BlockedAddressError):
                raise ScrapeError("url must point at a public address", 400) from None
            raise ScrapeError("The page could not be reached", 502) from None
        except (aiohttp.ClientError, ValueError):
            raise ScrapeError("The page could not be reached", 502) from None
    raise ScrapeError("The page redirected too many times", 502)


def decode(body: bytes, content_type: str) -> str:
    match = re.search(r"charset=[\"']?([\w.:-]+)", content_type, re.I)
    try:
        return body.decode(match.group(1) if match else "utf-8")
    except (LookupError, UnicodeDecodeError):
        return body.decode("utf-8", errors="replace")


def safe_url(value: str | None, base: str, schemes: tuple[str, ...]) -> str | None:
    if not value:
        return None
    absolute = urljoin(base, value.strip())
    return absolute if urlsplit(absolute).scheme in schemes else None


def absolutize(fragment: str, base: str) -> str:
    """Make links and images absolute, and drop links that aren't http, https, or mailto."""
    root = lxml_html.fragment_fromstring(fragment, create_parent="div")
    for a in root.xpath(".//a[@href]"):
        href = safe_url(a.get("href"), base, ("http", "https", "mailto"))
        if href:
            a.set("href", href)
        else:
            del a.attrib["href"]
    for img in root.xpath(".//img[@src]"):
        src = safe_url(img.get("src"), base, ("http", "https"))
        if src:
            img.set("src", src)
        else:
            img.drop_tree()
    return lxml_html.tostring(root, encoding="unicode")


def meta(doc, *names: str) -> str | None:
    for name in names:
        for value in doc.xpath(f'//meta[@property="{name}" or @name="{name}"]/@content'):
            if value.strip():
                return value.strip()
    return None


def extract_article(body: bytes, content_type: str, final_url: str) -> dict[str, Any]:
    text = decode(body, content_type)
    page = lxml_html.document_fromstring(text)
    readable = Document(text, url=final_url)
    article = readable.summary(html_partial=True)
    article_text = lxml_html.fragment_fromstring(article, create_parent="div").text_content().strip()
    if len(article_text) < MIN_ARTICLE_CHARS:
        raise ScrapeError("No readable article found on the page", 422)
    markdown = markdownify(absolutize(article, final_url), heading_style="ATX", bullets="-").strip()
    return {
        "finalUrl": final_url,
        "title": (readable.short_title() or "").strip() or (page.findtext(".//title") or "").strip() or urlsplit(final_url).hostname,
        "byline": meta(page, "author", "article:author", "og:article:author"),
        "excerpt": meta(page, "description", "og:description"),
        "image": safe_url(meta(page, "og:image"), final_url, ("http", "https")),
        "markdown": re.sub(r"\n{3,}", "\n\n", markdown),
    }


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
            await conn.execute("SELECT pg_advisory_xact_lock(hashtext('scrape_schema'))")
            await conn.execute(
                """CREATE TABLE IF NOT EXISTS scraped_pages (
                    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
                    user_id text NOT NULL,
                    url text NOT NULL,
                    final_url text NOT NULL,
                    title text NOT NULL,
                    image text,
                    markdown text NOT NULL,
                    saved_at timestamptz NOT NULL DEFAULT now()
                )"""
            )
            await conn.execute(
                "CREATE INDEX IF NOT EXISTS scraped_pages_user_idx ON scraped_pages (user_id, saved_at DESC)"
            )
            await conn.execute(
                """CREATE TABLE IF NOT EXISTS scrape_usage (
                    user_id text NOT NULL,
                    day date NOT NULL,
                    requests integer NOT NULL,
                    PRIMARY KEY (user_id, day)
                )"""
            )
        _schema_ready = True


async def use_daily_limit(user_id: str) -> bool:
    await ensure_schema()
    async with pool.connection() as conn:
        cur = await conn.execute(
            """INSERT INTO scrape_usage (user_id, day, requests) VALUES (%s, (now() AT TIME ZONE 'UTC')::date, 1)
               ON CONFLICT (user_id, day) DO UPDATE SET requests = scrape_usage.requests + 1
               RETURNING requests""",
            (user_id,),
        )
        row = await cur.fetchone()
    return row["requests"] <= DAILY_SCRAPES_PER_USER


def seconds_until_utc_midnight() -> int:
    now = datetime.now(UTC)
    midnight = (now + timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
    return int((midnight - now).total_seconds()) + 1


async def save_page(user_id: str, page: dict[str, Any]) -> str | None:
    async with pool.connection() as conn, conn.transaction():
        await conn.execute("SELECT pg_advisory_xact_lock(hashtext(%s))", (f"scrape_user:{user_id}",))
        cur = await conn.execute("SELECT count(*)::int AS total FROM scraped_pages WHERE user_id = %s", (user_id,))
        if (await cur.fetchone())["total"] >= MAX_SAVED_PAGES_PER_USER:
            return None
        cur = await conn.execute(
            """INSERT INTO scraped_pages (user_id, url, final_url, title, image, markdown)
               VALUES (%s, %s, %s, %s, %s, %s) RETURNING id""",
            (user_id, page["url"], page["finalUrl"], page["title"], page["image"], page["markdown"]),
        )
        return str((await cur.fetchone())["id"])


_jwks: jwt.PyJWKClient | None = None


def verify_token(token: str, issuer: str, jwks_url: str) -> str | None:
    global _jwks
    _jwks = _jwks or jwt.PyJWKClient(jwks_url)
    try:
        key = _jwks.get_signing_key_from_jwt(token)
        claims = jwt.decode(token, key, algorithms=["EdDSA"], issuer=issuer, audience=issuer)
    except jwt.PyJWTError:
        return None
    sub = claims.get("sub")
    return sub if isinstance(sub, str) and sub else None


async def caller(request: Request) -> str | None:
    header = request.headers.get("authorization", "")
    base = os.environ.get("NEON_AUTH_BASE_URL")
    jwks_url = os.environ.get("NEON_AUTH_JWKS_URL")
    if not header.lower().startswith("bearer ") or not base or not jwks_url:
        return None
    parts = urlsplit(base)
    # The JWKS fetch is a blocking HTTP call, so run it off the event loop.
    return await asyncio.to_thread(verify_token, header[7:].strip(), f"{parts.scheme}://{parts.netloc}", jwks_url)


def error(message: str, status: int, headers: dict[str, str] | None = None) -> JSONResponse:
    return JSONResponse({"error": message}, status_code=status, headers=headers)


def unauthorized() -> JSONResponse:
    return error("Unauthorized", 401, {"www-authenticate": "Bearer"})


async def read_body(request: Request) -> dict[str, Any] | JSONResponse:
    if not request.headers.get("content-type", "").lower().startswith("application/json"):
        return error(BODY_ERROR, 400)
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > MAX_BODY_BYTES:
        return error(f"Body must be at most {MAX_BODY_BYTES // 1024} KB", 413)
    raw = bytearray()
    async for chunk in request.stream():
        raw += chunk
        if len(raw) > MAX_BODY_BYTES:
            return error(f"Body must be at most {MAX_BODY_BYTES // 1024} KB", 413)
    try:
        body = json.loads(raw)
    except ValueError:
        return error(BODY_ERROR, 400)
    if not isinstance(body, dict):
        return error(BODY_ERROR, 400)
    url = body.get("url")
    if not isinstance(url, str) or not url.strip():
        return error("url must be a non-empty string", 400)
    if len(url) > MAX_URL_CHARS:
        return error(f"url must be at most {MAX_URL_CHARS} characters", 400)
    parts = urlsplit(url.strip())
    if not parts.scheme or not parts.netloc:
        return error("url is not a valid URL", 400)
    if "save" in body and not isinstance(body["save"], bool):
        return error("save must be true or false", 400)
    return body


@app.exception_handler(HTTPException)
async def http_error(request: Request, exc: HTTPException):
    return error("Not found" if exc.status_code == 404 else exc.detail, exc.status_code, exc.headers)


@app.exception_handler(ScrapeError)
async def scrape_error(request: Request, exc: ScrapeError):
    return error(str(exc), exc.status)


@app.exception_handler(Exception)
async def unexpected(request: Request, exc: Exception):
    log.exception("[scrape-web-page] request failed")
    return error("Scrape failed", 503)


@app.get("/")
async def describe():
    return {
        "name": "Get the main content of a web page as Markdown",
        "routes": ["POST /scrape { url, save? }", "GET /pages (lists your saved pages)"],
    }


@app.post("/scrape")
async def scrape(request: Request):
    user_id = await caller(request)
    if not user_id:
        return unauthorized()
    body = await read_body(request)
    if isinstance(body, JSONResponse):
        return body
    target = body["url"].strip()

    if not await use_daily_limit(user_id):
        return error(
            f"Daily limit of {DAILY_SCRAPES_PER_USER} scrapes reached. Try again tomorrow.",
            429,
            {"retry-after": str(seconds_until_utc_midnight())},
        )

    deadline = asyncio.get_running_loop().time() + FETCH_TIMEOUT_SECONDS
    try:
        raw, content_type, final_url = await fetch_page(target, deadline)
    except TimeoutError:
        return error("The page took longer than 10 seconds to load", 502)
    # Parsing is CPU work, so it runs in a thread to keep other requests moving.
    page = await asyncio.to_thread(extract_article, raw, content_type, final_url)
    result = {"url": target, **page}

    if body.get("save") is True:
        saved_id = await save_page(user_id, result)
        if saved_id is None:
            return error(f"Saved page limit of {MAX_SAVED_PAGES_PER_USER} reached.", 409)
        result["savedId"] = saved_id
    return result


@app.get("/pages")
async def pages(request: Request):
    user_id = await caller(request)
    if not user_id:
        return unauthorized()
    await ensure_schema()
    async with pool.connection() as conn:
        cur = await conn.execute(
            """SELECT id, url, final_url, title, image, saved_at
               FROM scraped_pages WHERE user_id = %s
               ORDER BY saved_at DESC LIMIT 20""",
            (user_id,),
        )
        rows = await cur.fetchall()
    return {"pages": [{**r, "id": str(r["id"]), "saved_at": r["saved_at"].isoformat()} for r in rows]}
