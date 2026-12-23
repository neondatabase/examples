import asyncio
import os
import re
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool

LIST_LIMIT = 100
MAX_ID = 2_147_483_647
TODO_COLUMNS = "id, title, completed, created_at"

pool = AsyncConnectionPool(
    os.environ.get("DATABASE_URL", ""),
    max_size=5,
    open=False,
    kwargs={"row_factory": dict_row},
)

_schema_ready = False
_schema_lock = asyncio.Lock()


async def ensure_schema() -> None:
    """Create the table if it does not exist, once per process."""
    global _schema_ready
    if _schema_ready:
        return
    async with _schema_lock:
        if _schema_ready:
            return
        async with pool.connection() as conn:
            await conn.execute(
                """CREATE TABLE IF NOT EXISTS todos (
                    id serial PRIMARY KEY,
                    title text NOT NULL,
                    completed boolean NOT NULL DEFAULT false,
                    created_at timestamptz NOT NULL DEFAULT now()
                )"""
            )
        _schema_ready = True


@asynccontextmanager
async def lifespan(app: FastAPI):
    await pool.open()
    yield
    await pool.close()


app = FastAPI(lifespan=lifespan)


@app.exception_handler(HTTPException)
async def http_error(request: Request, exc: HTTPException):
    # Unknown paths (404) and methods (405) answer in the same shape as the routes.
    return JSONResponse({"error": exc.detail}, status_code=exc.status_code, headers=exc.headers)


def error(message: str, status: int) -> JSONResponse:
    return JSONResponse({"error": message}, status_code=status)


def parse_id(raw: str) -> int | None:
    """Parse a route id as a positive serial value, or return None."""
    if not re.fullmatch(r"\d+", raw):
        return None
    value = int(raw)
    return value if 1 <= value <= MAX_ID else None


async def read_body(request: Request) -> dict[str, Any] | None:
    """Read a JSON object body, or return None when it is missing or malformed."""
    try:
        body = await request.json()
    except ValueError:
        return None
    return body if isinstance(body, dict) else None


def is_title(value: Any) -> bool:
    return isinstance(value, str) and value.strip() != ""


def todo(row: dict[str, Any]) -> dict[str, Any]:
    return {**row, "created_at": row["created_at"].isoformat()}


@app.get("/")
async def describe():
    return {
        "name": "REST API with FastAPI and Postgres",
        "routes": [
            "GET /todos",
            "POST /todos",
            "GET /todos/{id}",
            "PATCH /todos/{id}",
            "DELETE /todos/{id}",
        ],
    }


@app.get("/todos")
async def list_todos():
    await ensure_schema()
    async with pool.connection() as conn:
        cur = await conn.execute(
            f"SELECT {TODO_COLUMNS} FROM todos ORDER BY created_at DESC, id DESC LIMIT %s",
            (LIST_LIMIT,),
        )
        rows = await cur.fetchall()
    return [todo(row) for row in rows]


@app.post("/todos")
async def create_todo(request: Request):
    body = await read_body(request)
    if body is None:
        return error("Expected a JSON object body", 400)
    title = body.get("title")
    completed = body.get("completed", False)
    if not is_title(title):
        return error("title must be a non-empty string", 400)
    if not isinstance(completed, bool):
        return error("completed must be a boolean", 400)
    await ensure_schema()
    async with pool.connection() as conn:
        cur = await conn.execute(
            f"INSERT INTO todos (title, completed) VALUES (%s, %s) RETURNING {TODO_COLUMNS}",
            (title.strip(), completed),
        )
        row = await cur.fetchone()
    return JSONResponse(todo(row), status_code=201)


@app.get("/todos/{raw_id}")
async def get_todo(raw_id: str):
    todo_id = parse_id(raw_id)
    if todo_id is None:
        return error("id must be a positive integer", 400)
    await ensure_schema()
    async with pool.connection() as conn:
        cur = await conn.execute(f"SELECT {TODO_COLUMNS} FROM todos WHERE id = %s", (todo_id,))
        row = await cur.fetchone()
    return todo(row) if row else error("Not found", 404)


@app.patch("/todos/{raw_id}")
async def update_todo(raw_id: str, request: Request):
    todo_id = parse_id(raw_id)
    if todo_id is None:
        return error("id must be a positive integer", 400)
    body = await read_body(request)
    if body is None:
        return error("Expected a JSON object body", 400)
    title = body.get("title")
    completed = body.get("completed")
    if "title" in body and not is_title(title):
        return error("title must be a non-empty string", 400)
    if "completed" in body and not isinstance(completed, bool):
        return error("completed must be a boolean", 400)
    await ensure_schema()
    async with pool.connection() as conn:
        cur = await conn.execute(
            f"""UPDATE todos
                SET title = COALESCE(%s, title), completed = COALESCE(%s, completed)
                WHERE id = %s
                RETURNING {TODO_COLUMNS}""",
            (title.strip() if isinstance(title, str) else None, completed, todo_id),
        )
        row = await cur.fetchone()
    return todo(row) if row else error("Not found", 404)


@app.delete("/todos/{raw_id}")
async def delete_todo(raw_id: str):
    todo_id = parse_id(raw_id)
    if todo_id is None:
        return error("id must be a positive integer", 400)
    await ensure_schema()
    async with pool.connection() as conn:
        cur = await conn.execute("DELETE FROM todos WHERE id = %s", (todo_id,))
        deleted = cur.rowcount
    return Response(status_code=204) if deleted else error("Not found", 404)
