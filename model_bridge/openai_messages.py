"""Translate the local Agent SDK's Anthropic Messages requests with LiteLLM."""

import asyncio
import contextlib
import json
import os
import secrets
import socket
import sys

os.environ["LITELLM_LOG"] = "ERROR"
os.environ["LITELLM_TELEMETRY"] = "False"
with contextlib.redirect_stdout(sys.stderr):
    import litellm
    import uvicorn
    from starlette.applications import Starlette
    from starlette.responses import JSONResponse, StreamingResponse
    from starlette.routing import Route


def error(message, status):
    return JSONResponse({"type": "error", "error": {"type": "api_error", "message": message}}, status)


def quota_exhausted(exc):
    body = getattr(exc, "body", None)
    problem = body.get("error", body) if isinstance(body, dict) else {}
    code = getattr(exc, "code", None) or (problem.get("code") if isinstance(problem, dict) else None)
    return getattr(exc, "status_code", None) == 402 or code in (
        "insufficient_quota", "billing_hard_limit_reached", "payment_required",
        "organization_spend_limit_exceeded", "project_spend_limit_exceeded", "api_key_spend_limit_exceeded",
    )


def report_quota():
    print("YKW_OPENAI_QUOTA", file=sys.stderr, flush=True)


async def stream_messages(response):
    try:
        async for chunk in response:
            if isinstance(chunk, (str, bytes)):
                yield chunk
            else:
                frame = chunk.model_dump() if hasattr(chunk, "model_dump") else chunk
                yield f"event: {frame['type']}\ndata: {json.dumps(frame)}\n\n"
    except Exception as exc:
        if quota_exhausted(exc):
            report_quota()
        frame = {"type": "error", "error": {"type": "api_error", "message": "OpenAI stream failed"}}
        yield f"event: error\ndata: {json.dumps(frame)}\n\n"
    finally:
        close = getattr(response, "aclose", None)
        if close:
            await close()


def create_app(api_key, model, bridge_token):
    async def messages(request):
        supplied = request.headers.get("x-api-key", "") or request.headers.get(
            "authorization", ""
        ).removeprefix("Bearer ")
        if not secrets.compare_digest(supplied.encode(), bridge_token.encode()):
            return error("Invalid bridge credential", 401)
        body = bytearray()
        async for chunk in request.stream():
            if len(body) + len(chunk) > 1024 * 1024:
                return error("Messages request is too large", 413)
            body.extend(chunk)
        try:
            payload = json.loads(body)
        except (UnicodeError, ValueError):
            return error("Expected a JSON body", 400)
        if not isinstance(payload, dict) or not isinstance(payload.get("messages"), list):
            return error("Expected a Messages request", 400)
        max_tokens = payload.get("max_tokens")
        if type(max_tokens) is not int or max_tokens < 1:
            return error("Expected a positive max_tokens", 400)
        stream = payload.get("stream") is True
        try:
            response = await litellm.anthropic.messages.acreate(
                messages=payload["messages"], system=payload.get("system"),
                max_tokens=min(max_tokens, 4500), stream=stream,
                model=f"openai/{model}", api_key=api_key, api_base="https://api.openai.com/v1",
                store=False, num_retries=0, timeout=65,
            )
            if stream:
                return StreamingResponse(stream_messages(response), media_type="text/event-stream")
            return JSONResponse(response.model_dump() if hasattr(response, "model_dump") else response)
        except Exception as exc:
            # Provider errors may include request data or credentials.
            if quota_exhausted(exc):
                report_quota()
                return error("OpenAI API credits are exhausted", 402)
            received = getattr(exc, "status_code", None)
            status = received if isinstance(received, int) and 400 <= received < 600 else 502
            return error("OpenAI request failed", status)

    return Starlette(routes=[Route("/v1/messages", messages, methods=["POST"])])


async def main():
    # An anonymous pipe carries startup credentials and closes when the parent exits.
    startup = json.loads(sys.stdin.buffer.readline(8193))
    app = create_app(startup["apiKey"], startup["model"], startup["token"])
    litellm.suppress_debug_info = True
    loop = asyncio.get_running_loop()
    parent_fd = sys.stdin.fileno()
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        sock.setblocking(False)
        server = uvicorn.Server(uvicorn.Config(
            app, access_log=False, log_level="critical", lifespan="off", timeout_graceful_shutdown=5,
        ))

        def watch_parent():
            if not os.read(parent_fd, 4096):
                loop.remove_reader(parent_fd)
                server.should_exit = True

        loop.add_reader(parent_fd, watch_parent)
        try:
            serving = asyncio.create_task(server.serve(sockets=[sock]))
            while not server.started:
                if serving.done():
                    await serving
                    raise RuntimeError("Bridge did not start")
                await asyncio.sleep(0.02)
            print(json.dumps({"port": sock.getsockname()[1]}), flush=True)
            with contextlib.redirect_stdout(sys.stderr):
                await serving
        finally:
            loop.remove_reader(parent_fd)


if __name__ == "__main__":
    asyncio.run(main())
