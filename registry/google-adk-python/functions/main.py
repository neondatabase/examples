import hmac
import logging
import os
import re
import uuid
from typing import Any

from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse
from google import genai
from google.adk.agents import LlmAgent
from google.adk.models import Gemini
from google.adk.runners import InMemoryRunner
from google.adk.tools import google_search
from google.genai import types
from starlette.exceptions import HTTPException

MODEL = "gemini-3-flash"
APP_NAME = "fact_checker"
VERDICTS = ("TRUE", "FALSE", "MISLEADING", "UNVERIFIABLE")
MAX_CLAIM_CHARS = 2_000

INSTRUCTION = """You verify claims for a fact-checking API.

Search Google before answering, then reply in two parts:
- A first line holding only one verdict: TRUE, FALSE, MISLEADING, or UNVERIFIABLE.
- Two or three sentences explaining what the sources say, including any important date or figure.

Base the verdict only on the search results, and don't number or bullet the parts. Answer FALSE or MISLEADING only when a source says the claim is wrong. Finding no record of something doesn't make it false, so answer UNVERIFIABLE when no source confirms or contradicts the claim, and say what is missing."""

log = logging.getLogger("fact-check")


class UpstreamError(Exception):
    def __init__(self, message: str, status: int | None):
        super().__init__(message)
        self.status = status


def create_runner() -> InMemoryRunner | None:
    token = os.environ.get("NEON_AI_GATEWAY_TOKEN")
    base_url = os.environ.get("NEON_AI_GATEWAY_BASE_URL")
    if not token or not base_url:
        return None
    client = genai.Client(
        # The gateway reads the Authorization header. The SDK still requires an API key, so pass
        # a placeholder; the gateway ignores it.
        api_key="placeholder",
        http_options=types.HttpOptions(
            base_url=f"{base_url}/gemini",
            api_version="v1beta",
            headers={"Authorization": f"Bearer {token}"},
        ),
    )
    agent = LlmAgent(
        name=APP_NAME,
        description="Verifies claims against Google Search results.",
        instruction=INSTRUCTION,
        model=Gemini(model=MODEL, client=client),
        tools=[google_search],
    )
    return InMemoryRunner(agent=agent, app_name=APP_NAME)


def read_verdict(reply: str) -> str | None:
    first_line = reply.split("\n", 1)[0]
    for char in "*_`#":
        first_line = first_line.replace(char, "")
    first_line = first_line.strip().upper()
    return first_line if first_line in VERDICTS else None


async def fact_check(runner: InMemoryRunner, claim: str) -> dict[str, Any]:
    # Each request gets its own session, deleted afterward, so nothing builds up in memory.
    session = await runner.session_service.create_session(app_name=APP_NAME, user_id="api", session_id=str(uuid.uuid4()))
    reply = ""
    queries: dict[str, None] = {}
    sources: dict[str, dict[str, str | None]] = {}
    search_entry_point = None
    try:
        message = types.Content(role="user", parts=[types.Part(text=claim)])
        async for event in runner.run_async(user_id="api", session_id=session.id, new_message=message):
            if event.error_code:
                # ADK reports upstream HTTP failures as events. error_code is the error's class
                # name, such as ClientError, and error_message starts with the HTTP status.
                message = event.error_message or str(event.error_code)
                status = re.match(r"(\d{3})\b", message)
                raise UpstreamError(message, int(status.group(1)) if status else None)
            text = "".join(part.text or "" for part in (event.content.parts if event.content else None) or [])
            if event.content and event.content.role == "model" and text:
                reply = text
            metadata = event.grounding_metadata
            if metadata:
                for query in metadata.web_search_queries or []:
                    queries[query] = None
                for chunk in metadata.grounding_chunks or []:
                    if chunk.web and chunk.web.uri:
                        sources[chunk.web.uri] = {"title": chunk.web.title, "uri": chunk.web.uri}
                entry = metadata.search_entry_point
                if entry and (entry.rendered_content or entry.sdk_blob):
                    search_entry_point = {
                        k: v
                        for k, v in {"renderedContent": entry.rendered_content, "sdkBlob": entry.sdk_blob}.items()
                        if v
                    }
    finally:
        await runner.session_service.delete_session(app_name=APP_NAME, user_id="api", session_id=session.id)

    if not reply:
        raise UpstreamError("The agent returned no answer", None)
    result: dict[str, Any] = {"reply": reply}
    if verdict := read_verdict(reply):
        result["verdict"] = verdict
    result["queries"] = list(queries)
    result["sources"] = list(sources.values())
    if search_entry_point:
        result["searchEntryPoint"] = search_entry_point
    return result


def failure_response(exc: Exception) -> JSONResponse:
    status = getattr(exc, "status", None) or getattr(exc, "code", None)
    if status == 429:
        return JSONResponse({"error": "AI Gateway rate limit or credit limit reached"}, status_code=429)
    if status in (401, 403):
        return JSONResponse({"error": "AI Gateway rejected the credentials"}, status_code=502)
    log.exception("[fact-check] failed", exc_info=exc)
    return JSONResponse({"error": "Fact check failed"}, status_code=502)


def is_authorized(request: Request, expected: str) -> bool:
    header = request.headers.get("authorization", "")
    provided = header[len("Bearer ") :] if header.startswith("Bearer ") else ""
    return hmac.compare_digest(provided.encode(), expected.encode())


app = FastAPI()


@app.exception_handler(HTTPException)
async def http_error(request: Request, exc: HTTPException):
    if exc.status_code == 405:
        return Response(status_code=405, headers={"allow": "POST"})
    return JSONResponse({"error": "Not found"}, status_code=exc.status_code)


@app.api_route("/", methods=["GET", "PUT", "PATCH", "DELETE"])
async def wrong_method():
    return Response(status_code=405, headers={"allow": "POST"})


@app.post("/")
async def check(request: Request):
    # Function URLs are public, and every request spends AI Gateway credits.
    expected = os.environ.get("FACT_CHECK_FUNCTION_TOKEN", "")
    if len(expected) < 32:
        return JSONResponse({"error": "FACT_CHECK_FUNCTION_TOKEN is unset or shorter than 32 characters"}, status_code=503)
    if not is_authorized(request, expected):
        return JSONResponse({"error": "Unauthorized"}, status_code=401)

    try:
        body = await request.json()
    except ValueError:
        return JSONResponse({"error": "Expected a JSON body"}, status_code=400)
    claim = body.get("claim") if isinstance(body, dict) else None
    if not isinstance(claim, str) or not claim.strip() or len(claim) > MAX_CLAIM_CHARS:
        return JSONResponse({"error": "Provide a claim of 1-2000 characters"}, status_code=400)

    runner = create_runner()
    if runner is None:
        return JSONResponse(
            {"error": "AI Gateway is not enabled. Run `neon config add ai-gateway`, then `neon deploy --env .env.local`."},
            status_code=503,
        )
    try:
        result = await fact_check(runner, claim)
    except Exception as exc:
        return failure_response(exc)
    return {**result, "model": MODEL}
