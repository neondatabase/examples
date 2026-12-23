import json
import logging
import os
import random
from typing import Any

from agents import (
    Agent,
    OpenAIChatCompletionsModel,
    RunConfig,
    Runner,
    function_tool,
    set_tracing_disabled,
)
from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse, StreamingResponse
from openai import AsyncOpenAI
from openai.types.responses import ResponseTextDeltaEvent
from pydantic import BaseModel, Field
from starlette.exceptions import HTTPException

# The SDK exports traces to OpenAI with OPENAI_API_KEY; this template uses the gateway only.
set_tracing_disabled(True)

MODEL = "gpt-5-4-mini"
MAX_CHARS = 20_000

log = logging.getLogger("openai-agents")


@function_tool
def roll_dice(count: int = Field(ge=1, le=10, description="How many dice to roll")) -> str:
    """Roll one to ten six-sided dice and return the rolls and total."""
    return json.dumps({"rolls": [random.randint(1, 6) for _ in range(count)]})


chat_agent = Agent(
    name="assistant",
    instructions=(
        "You are a concise assistant. Call roll_dice when the user asks for dice rolls, "
        "then report the individual rolls and the total."
    ),
    tools=[roll_dice],
)

billing_agent = Agent(
    name="billing",
    handoff_description="Handles charges, invoices, refunds, and subscriptions.",
    instructions=(
        "You are a billing specialist. Answer billing questions concisely. "
        "If you need account details, ask for them once."
    ),
)

technical_agent = Agent(
    name="technical",
    handoff_description="Handles errors, outages, configuration, and API usage.",
    instructions=(
        "You are a technical support specialist. Answer technical questions concisely "
        "and give one concrete next step."
    ),
)

triage_agent = Agent(
    name="triage",
    instructions=(
        "You triage support requests. Hand billing and payment questions to the billing agent "
        "and errors, outages, configuration, or API questions to the technical agent. "
        "Do not answer their questions yourself."
    ),
    handoffs=[billing_agent, technical_agent],
)


# Change this schema to extract the fields your app needs.
class Contact(BaseModel):
    name: str = Field(description="The person's full name")
    email: str = Field(description="The email address")
    joinedAt: str = Field(description="The join date as written in the text, or an empty string")


extract_agent = Agent(
    name="extractor",
    instructions=(
        "Extract the requested contact fields from the user's text. "
        "Use an empty string for anything the text does not mention."
    ),
    output_type=Contact,
)


def run_config() -> RunConfig | None:
    """Every agent runs on AI Gateway's Chat Completions endpoint, which works with the whole
    catalog. Neon injects the token and base URL once AI Gateway is on."""
    token = os.environ.get("NEON_AI_GATEWAY_TOKEN")
    base_url = os.environ.get("NEON_AI_GATEWAY_BASE_URL")
    if not token or not base_url:
        return None
    client = AsyncOpenAI(api_key=token, base_url=f"{base_url}/v1")
    return RunConfig(model=OpenAIChatCompletionsModel(model=MODEL, openai_client=client))


app = FastAPI()


def error(message: str, status: int) -> JSONResponse:
    return JSONResponse({"error": message}, status_code=status)


@app.exception_handler(HTTPException)
async def http_error(request: Request, exc: HTTPException):
    if exc.status_code == 405:
        return Response(status_code=405, headers={"allow": "POST"})
    return error("Not found", exc.status_code)


NOT_ENABLED = "AI Gateway is not enabled. Run `neon config add ai-gateway`, then `neon deploy --env .env.local`."


async def read_object(request: Request) -> dict[str, Any] | None:
    try:
        body = await request.json()
    except ValueError:
        return None
    return body if isinstance(body, dict) else {}


def is_text(value: Any) -> bool:
    return isinstance(value, str) and value.strip() != "" and len(value) <= MAX_CHARS


def is_message(message: Any) -> bool:
    return (
        isinstance(message, dict)
        and message.get("role") in ("user", "assistant", "system")
        and is_text(message.get("content"))
    )


@app.post("/chat")
async def chat(request: Request):
    config = run_config()
    if config is None:
        return error(NOT_ENABLED, 503)
    body = await read_object(request)
    if body is None:
        return error("Expected a JSON body", 400)
    messages = body.get("messages")
    if (
        not isinstance(messages, list)
        or not 1 <= len(messages) <= 50
        or not all(is_message(m) for m in messages)
        or not any(m["role"] == "user" for m in messages)
    ):
        return error(
            "Provide 1-50 messages with a role (user, assistant, system) and 1-20000 character "
            "content, including at least one user message",
            400,
        )

    history = [{"role": m["role"], "content": m["content"]} for m in messages]
    result = Runner.run_streamed(chat_agent, history, max_turns=8, run_config=config)

    async def text():
        try:
            async for event in result.stream_events():
                if event.type == "raw_response_event" and isinstance(event.data, ResponseTextDeltaEvent):
                    yield event.data.delta
        except Exception:
            # The response has started, so the stream ends early and the error goes to the logs.
            log.exception("OpenAI Agents chat stream failed")

    return StreamingResponse(text(), media_type="text/plain; charset=utf-8", headers={"cache-control": "no-store"})


@app.post("/triage")
async def triage(request: Request):
    config = run_config()
    if config is None:
        return error(NOT_ENABLED, 503)
    body = await read_object(request)
    if body is None:
        return error("Expected a JSON body", 400)
    if not is_text(body.get("message")):
        return error("Provide a message of 1-20000 characters", 400)
    try:
        result = await Runner.run(triage_agent, body["message"], max_turns=6, run_config=config)
    except Exception:
        log.exception("OpenAI Agents triage failed")
        return error("Triage request failed", 502)
    return {"agent": result.last_agent.name, "reply": result.final_output}


@app.post("/extract")
async def extract(request: Request):
    config = run_config()
    if config is None:
        return error(NOT_ENABLED, 503)
    body = await read_object(request)
    if body is None:
        return error("Expected a JSON body", 400)
    if not is_text(body.get("text")):
        return error("Provide text of 1-20000 characters", 400)
    try:
        result = await Runner.run(extract_agent, body["text"], max_turns=3, run_config=config)
    except Exception:
        log.exception("OpenAI Agents extraction failed")
        return error("Extraction request failed", 502)
    return {"data": result.final_output.model_dump(), "model": MODEL}
