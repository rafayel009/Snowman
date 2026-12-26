from fastapi import FastAPI, Request
from fastapi.responses import RedirectResponse

app = FastAPI(title="Snowman redirect")
TARGET = "https://snowball-valley.onrender.com"

@app.api_route("/{path:path}", methods=["GET", "HEAD"])
async def redirect_all(request: Request, path: str = ""):
    url = TARGET + "/" + path
    if request.url.query:
        url += "?" + request.url.query
    return RedirectResponse(url=url, status_code=302)
