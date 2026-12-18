from fastapi import FastAPI
from pydantic import BaseModel

app = FastAPI()


@app.get("/")
async def root():
    return {"message": "Hello from Neon Functions!"}


class Greeting(BaseModel):
    name: str


@app.post("/greetings")
async def create_greeting(greeting: Greeting):
    return {"message": f"Hello, {greeting.name}!"}
