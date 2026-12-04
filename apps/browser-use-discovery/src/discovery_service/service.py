"""Authenticated, single-replica job API on the trusted host running the launcher.

Every request carries ``Authorization: Bearer <unix-seconds>.<nonce>.<signature>``. The signature is
HMAC-SHA256 over ``v2``, the method, path, timestamp, nonce, idempotency key and the SHA-256 of the body, so a
captured header cannot be reused for another body, key, path or method. Each nonce is accepted once within the
clock-skew window, which turns a replayed request into ``401``.
"""

import asyncio
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
import hashlib
import hmac
import json
import os
import re
import subprocess
import time

from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from discovery_service.broker import make_model
from discovery_service.launcher import Config, diag, discover, recover
from discovery_service.policy import PolicyError, match_request, match_target
from discovery_service.protocol import (
    MAX_STDIN_BYTES, DiscoveryRequest, DiscoveryResponse, RecoveryRequest, RecoveryResponse, parse_recovery_request,
    parse_request,
)

RESULT_TTL_SECONDS = 900
JOB_LIMIT = 128
SIGNATURE_WINDOW_SECONDS = 60
NONCE_LIMIT = 4096
DISCOVERIES = '/internal/v1/discoveries'
RECOVERIES = '/internal/v1/recoveries'
AUTHORIZATION = re.compile(r'Bearer ([0-9]{10})\.([0-9a-f]{32})\.([0-9a-f]{64})')


def signed_message(method: str, path: str, timestamp: str, nonce: str, idempotency_key: str, body: bytes) -> bytes:
    """The canonical string both sides sign (mirrors apps/worker/src/discovery-client.ts)."""
    digest = hashlib.sha256(body).hexdigest()
    return f'v2\n{method}\n{path}\n{timestamp}\n{nonce}\n{idempotency_key}\n{digest}'.encode()


class NonceCache:
    """Nonces seen inside the signature window. Bounded: when full of live nonces, new requests are refused."""

    def __init__(self, limit: int = NONCE_LIMIT) -> None:
        self.limit = limit
        self.seen: dict[str, float] = {}

    def claim(self, nonce: str, now: float) -> bool | None:
        """True: first use. False: a replay. None: the cache is full of unexpired nonces."""
        if nonce in self.seen and self.seen[nonce] > now:
            return False
        if len(self.seen) >= self.limit:
            for key in [key for key, expiry in self.seen.items() if expiry <= now]:
                del self.seen[key]
            if len(self.seen) >= self.limit:
                return None
        # Keep it past both edges of the window: a timestamp may sit up to the window ahead of this clock.
        self.seen[nonce] = now + 2 * SIGNATURE_WINDOW_SECONDS
        return True


@dataclass
class Job:
    request: DiscoveryRequest | RecoveryRequest | None
    steps: int = 0
    task: asyncio.Task | None = None
    result: DiscoveryResponse | RecoveryResponse | None = None
    finished_at: float = 0
    run_id: str = field(init=False)
    recovery_fingerprint: bytes | None = field(init=False, default=None)

    def __post_init__(self) -> None:
        assert self.request is not None
        self.run_id = self.request.runId
        if isinstance(self.request, RecoveryRequest):
            self.recovery_fingerprint = self._fingerprint(self.request)

    @staticmethod
    def _fingerprint(request: RecoveryRequest) -> bytes:
        canonical = json.dumps(request.model_dump(mode='json'), sort_keys=True, separators=(',', ':'))
        digest = hashlib.sha256(canonical.encode())
        if request.model is not None:  # JSON serialization masks SecretStr.
            digest.update(b'\0' + request.model.apiKey.get_secret_value().encode())
        return digest.digest()

    def matches(self, request: DiscoveryRequest | RecoveryRequest) -> bool:
        if isinstance(request, RecoveryRequest):
            return self.recovery_fingerprint == self._fingerprint(request)
        return self.request == request

    @property
    def kind(self) -> str:
        return 'recovery' if self.recovery_fingerprint is not None else 'discovery'

    def refusal(self, status: str, reason: str) -> DiscoveryResponse | RecoveryResponse:
        cls = RecoveryResponse if self.kind == 'recovery' else DiscoveryResponse
        return cls(runId=self.run_id, status=status, reason=reason)

    def progress(self, steps: int) -> None:
        self.steps = steps

    def finish(self, result: DiscoveryResponse | RecoveryResponse) -> None:
        if self.kind == 'recovery':
            self.request = None  # Polling and idempotent retries need the result and fingerprint only.
        self.result = result
        self.finished_at = time.monotonic()


def job_slots(raw: str | None) -> int:
    """Concurrent agent containers (DISCOVERY_JOB_SLOTS, 1-3; default 1). Each holds the agent memory limit."""
    value = int(raw or '1') if (raw or '1').isdigit() else 0
    if not 1 <= value <= 3:
        raise ValueError('DISCOVERY_JOB_SLOTS must be 1, 2 or 3')
    return value


def model_configured(spec: str) -> bool:
    """Whether the model can be built here (its provider key present). Builds a client only: no network request."""
    try:
        make_model(spec)
    except (ValueError, ImportError, RuntimeError):
        return False
    return True


def create_app(config: Config, secret: str, *, runner=discover, recover_runner=recover, slots: int = 1) -> Starlette:
    if len(secret) < 32:
        raise ValueError('DISCOVERY_SERVICE_TOKEN requires at least 32 characters')
    match_target(config.fixture_url, config.fixture_url)
    if not config.model:
        raise ValueError('DISCOVERY_MODEL is required')
    model_ready = model_configured(config.model) if runner is discover else True
    if not model_ready:
        diag('discovery.config_error', code='model_not_configured')
    jobs: dict[str, Job] = {}
    nonces = NonceCache()
    cleanup = {'failures': 0}

    def credentials(request: Request) -> tuple[str, str, str] | None:
        """Header shape and clock window only: cheap checks before reading any body."""
        match = AUTHORIZATION.fullmatch(request.headers.get('authorization', ''))
        if not match or abs(time.time() - int(match.group(1))) > SIGNATURE_WINDOW_SECONDS:
            return None
        return match.group(1), match.group(2), match.group(3)

    def verify(request: Request, parts: tuple[str, str, str] | None, body: bytes) -> JSONResponse | None:
        """None when the signature is valid and its nonce is new; otherwise the refusal to send."""
        if parts is None:
            return JSONResponse({}, 401)
        timestamp, nonce, signature = parts
        key = request.headers.get('idempotency-key', '')
        expected = hmac.new(secret.encode(), signed_message(request.method, request.url.path, timestamp, nonce, key, body),
                            hashlib.sha256).hexdigest()
        if not hmac.compare_digest(signature, expected):
            return JSONResponse({}, 401)
        claimed = nonces.claim(nonce, time.time())
        if claimed is None:
            return JSONResponse({}, 503)
        return None if claimed else JSONResponse({}, 401)

    async def work(job: Job) -> None:
        try:
            run = recover_runner if job.kind == 'recovery' else runner
            assert job.request is not None
            result, stats = await run(job.request, config, on_progress=job.progress)
            if isinstance(stats, dict) and stats.get('cleanup') == 'failed':
                cleanup['failures'] += 1
        except asyncio.CancelledError:
            result = job.refusal('CANCELLED', 'cancelled')
        except Exception as err:
            diag('discovery.service_error', code=type(err).__name__)
            result = job.refusal('FAILED', 'agent_error')
        job.finish(result)

    @asynccontextmanager
    async def lifespan(_app):
        yield
        active = [job.task for job in jobs.values() if job.task and not job.task.done()]
        for task in active:
            task.cancel()
        await asyncio.gather(*active, return_exceptions=True)

    def capacity() -> dict[str, int | str]:
        """Counts only: one active job at a time across every worker and tenant (no queue, no fairness)."""
        return {
            'activeJobs': sum(1 for job in jobs.values() if job.result is None),
            'jobSlots': slots,
            'cleanupFailures': cleanup['failures'],
            # Jobs normally bring the run's own model and Settings key. This is the operator's DISCOVERY_MODEL fallback
            # for a job without one; not_configured refuses such a job as BLOCKED / model_not_configured.
            'defaultModel': 'ready' if model_ready else 'not_configured',
        }

    async def health(_request: Request) -> JSONResponse:
        if runner is not discover:
            return JSONResponse({'status': 'ready', **capacity()})
        try:
            image = await asyncio.to_thread(
                subprocess.run, [config.docker, 'image', 'inspect', config.image],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3,
            )
        except (OSError, subprocess.TimeoutExpired):
            return JSONResponse({'status': 'unavailable'}, 503)
        if image.returncode != 0:
            return JSONResponse({'status': 'unavailable'}, 503)
        return JSONResponse({'status': 'ready', **capacity()})

    def respond(job: Job, status: int = 200) -> JSONResponse:
        data = {'jobId': job.run_id, 'agentSteps': job.steps}
        if job.result is not None:
            data['result'] = job.result.wire()
        return JSONResponse(data, status_code=status, headers={'Cache-Control': 'no-store'})

    async def read_body(request: Request) -> bytes | JSONResponse:
        raw = bytearray()
        try:
            async with asyncio.timeout(5):
                async for chunk in request.stream():
                    if len(raw) + len(chunk) > MAX_STDIN_BYTES:
                        return JSONResponse({}, 413)
                    raw.extend(chunk)
        except TimeoutError:
            return JSONResponse({}, 408)
        return bytes(raw)

    async def submit(request: Request) -> JSONResponse:
        parts = credentials(request)
        if parts is None:
            return JSONResponse({}, 401)
        raw = await read_body(request)
        if isinstance(raw, JSONResponse):
            return raw
        if (refused := verify(request, parts, raw)) is not None:
            return refused
        recovering = request.url.path == RECOVERIES
        try:
            if recovering:
                job_request = parse_recovery_request(raw)  # kind defaults to recovery; size and one-line rules apply to the raw bytes
            else:
                job_request = parse_request(raw)
                match_request(config.fixture_url, config.live_sites, job_request.targetUrl, job_request.live)
        except (ValueError, PolicyError, RecursionError):
            return JSONResponse({}, 422)
        if request.headers.get('idempotency-key') != f'{job_request.runId}:{job_request.schemaVersion}':
            return JSONResponse({}, 400)
        now = time.monotonic()
        for key, job in list(jobs.items()):
            if job.finished_at and now - job.finished_at >= RESULT_TTL_SECONDS:
                del jobs[key]
        slot = f'{"recovery" if recovering else "discovery"}:{job_request.runId}'
        existing = jobs.get(slot)
        if existing:
            return respond(existing, 202) if existing.matches(job_request) else JSONResponse({}, 409)
        if len(jobs) >= JOB_LIMIT or sum(1 for job in jobs.values() if job.result is None) >= slots:
            return JSONResponse({}, 429)
        job = jobs[slot] = Job(job_request)
        job.task = asyncio.create_task(work(job))
        return respond(job, 202)

    async def resource(request: Request) -> JSONResponse:
        parts = credentials(request)
        if parts is None:
            return JSONResponse({}, 401)
        raw = await read_body(request)
        if isinstance(raw, JSONResponse):
            return raw
        if (refused := verify(request, parts, raw)) is not None:
            return refused
        if raw:  # status and cancellation take no body
            return JSONResponse({}, 400)
        job = jobs.get(f'{"recovery" if request.url.path.startswith(RECOVERIES) else "discovery"}:{request.path_params["job_id"]}')
        if not job or (job.finished_at and time.monotonic() - job.finished_at >= RESULT_TTL_SECONDS):
            return JSONResponse({}, 404)
        if request.method == 'DELETE' and job.task and not job.task.done() and not job.task.cancelling():
            job.task.cancel()
            await asyncio.gather(job.task, return_exceptions=True)
            if job.result is None:  # cancelled before the task entered work()
                cancelled = job.refusal('CANCELLED', 'cancelled')
                if isinstance(cancelled, RecoveryResponse):
                    cancelled.siteWrites = 0
                job.finish(cancelled)
        if request.url.path.endswith('/events'):
            return JSONResponse({'agentSteps': job.steps}, headers={'Cache-Control': 'no-store'})
        return respond(job)

    routes = [Route('/internal/health', health)]
    for base in (DISCOVERIES, RECOVERIES):
        routes += [
            Route(base, submit, methods=['POST']),
            Route(base + '/{job_id}', resource, methods=['GET', 'DELETE']),
            Route(base + '/{job_id}/events', resource),
        ]
    return Starlette(routes=routes, lifespan=lifespan)


if __name__ == '__main__':
    import uvicorn

    app = create_app(Config.from_env(), os.environ.get('DISCOVERY_SERVICE_TOKEN', ''), slots=job_slots(os.environ.get('DISCOVERY_JOB_SLOTS')))
    # Loopback by default. A container deployment binds its private network (DISCOVERY_SERVICE_HOST=0.0.0.0) and
    # relies on that network admitting only the worker; every request is still signed.
    host = os.environ.get('DISCOVERY_SERVICE_HOST', '127.0.0.1')
    if host not in ('127.0.0.1', '::1', '0.0.0.0'):
        raise SystemExit('DISCOVERY_SERVICE_HOST must be 127.0.0.1, ::1 or 0.0.0.0')
    uvicorn.run(app, host=host, port=int(os.environ.get('DISCOVERY_SERVICE_PORT', '4600')),
                access_log=False, proxy_headers=False, limit_concurrency=32)
