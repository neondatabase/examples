# Python function

This template is a minimal [Neon Function](https://neon.com/docs/compute/functions/overview) written in Python. It is a [FastAPI](https://fastapi.tiangolo.com/) app with two routes: one that returns JSON, and one that validates a JSON request body.

## Scaffold it

Install the latest Neon CLI and [uv](https://docs.astral.sh/uv/), then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new python
```

The CLI writes `functions/python/pyproject.toml` and `functions/python/main.py`, locks the project's dependencies with `uv lock`, and declares the function in `neon.ts` with its runtime:

```ts
python: {
  name: "Python function",
  source: "./functions/python",
  runtime: "python314",
},
```

The app is `main:app`, the default entrypoint, so `neon.ts` doesn't list it.

Add dependencies with `uv add` in `functions/python`, which keeps `uv.lock` current. A deploy installs exactly what `uv.lock` pins.

## Routes

| Route | Returns |
| --- | --- |
| `GET /` | `{"message": "Hello from Neon Functions!"}` |
| `POST /greetings` | `{"message": "Hello, <name>!"}` for a body of `{"name": "<name>"}`. Without a `name`, FastAPI answers `422` with the missing field. |

Any other path returns `404`.

## Add an endpoint

Declare each endpoint as its own route in `main.py`, as `create_greeting` does:

```python
class Item(BaseModel):
    title: str


@app.post("/items")
async def create_item(item: Item):
    return {"title": item.title}
```

FastAPI parses and validates the body into the model and returns what the function returns as JSON. It picks the first route that matches a request, so don't add a catch-all route such as `/{path:path}`: routes declared after it would never be called.

## Run locally

`neon dev` doesn't run Python functions yet. Run the app with uvicorn from `functions/python`:

```bash
uv run --with uvicorn uvicorn main:app --reload
```

```bash
curl http://127.0.0.1:8000/
```

```json
{ "message": "Hello from Neon Functions!" }
```

```bash
curl -X POST http://127.0.0.1:8000/greetings -H 'content-type: application/json' -d '{"name": "Ada"}'
```

```json
{ "message": "Hello, Ada!" }
```

## Deploy

```bash
neon deploy
neon functions get python
```

`neon functions get` prints the function's public URL. Call it with the same requests, using that URL in place of `http://127.0.0.1:8000`.
