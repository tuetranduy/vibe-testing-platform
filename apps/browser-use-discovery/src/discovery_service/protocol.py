"""Wire contracts.

Two boundaries live here:

1. The one-shot Node <-> launcher protocol (``discovery.v1``): one JSON line on stdin, one JSON line on stdout.
2. The launcher <-> container IPC: newline-delimited JSON frames over the container's stdin/stdout. Everything the
   container sends is untrusted (it hosts model-authored Python), so frames are size-bounded, typed and re-validated.
"""

from __future__ import annotations

import json
import re
import unicodedata
from typing import Annotated, Any, Literal, cast

from pydantic import BaseModel, ConfigDict, Field, SecretStr, ValidationError, model_validator

SCHEMA_VERSION = 'discovery.v1'
Status = Literal['COMPLETED', 'PARTIAL', 'BLOCKED', 'FAILED', 'CANCELLED']
# Why a job ended. Codes only: never page text, model output or provider messages.
# The egress proxy's refusal codes (egress_proxy.REASONS).
EgressReason = Literal[
    'not_allowlisted', 'forbidden_address', 'connect_denied', 'bad_request', 'unresolvable', 'upstream_error',
    'method_denied', 'upgrade_denied', 'tls_error', 'rate_limited',
]
Reason = Literal[
    'ok', 'no_valid_candidates', 'timeout', 'max_steps', 'hard_deadline', 'cancelled', 'agent_error', 'no_result',
    'target_not_allowed', 'model_not_configured', 'docker_unavailable', 'invalid_request',
]
# Why the broker dropped an agent's candidate (sanitize_candidates). Codes only, one per dropped candidate.
DropReason = Literal[
    'invalid_fields', 'duplicate', 'path_invalid', 'path_not_observed', 'unsafe_text', 'over_limit', 'agent_unsuccessful',
]

# Mirrors packages/contracts/src/discovery.ts.
DEFAULT_JOB_SECONDS, MAX_JOB_SECONDS = 480, 600
MIN_JOB_SECONDS = 10
MAX_JOB_DURATION_MS = (MAX_JOB_SECONDS + 60) * 1000
MAX_CANDIDATES = 12

MAX_STDIN_BYTES = 16 * 1024
MAX_FRAME_BYTES = 4 * 1024 * 1024  # one IPC line (a model request with history; screenshots are off)

# Matches the Node-side Zod validation of launcher stdout.
TITLE_MIN, TITLE_MAX = 3, 80
GOAL_MIN, GOAL_MAX = 10, 500
RATIONALE_MAX = 300
ITEM_MAX = 180  # each expectedBehavior / negativeCases entry
EXPECTED_MAX, NEGATIVE_MAX = 5, 5
PATH_MAX_LEN, PATHS_MAX = 180, 8
# Phase B: the run's requirement, as the agent's focus (untrusted text, like page content).
FOCUS_MIN, FOCUS_MAX = 10, 1000
# Phase C: unverified exploratory findings (hypotheses; never verdicts).
MAX_FINDINGS = 5
OBSERVATION_MIN, OBSERVATION_MAX = 10, 300
FINDING_EXPECTED_MIN = 3
REPRODUCTION_MAX = 6
Severity = Literal['low', 'medium', 'high']
RUN_ID = re.compile(r'^[A-Za-z0-9_-]{1,128}$')

class SnapshotPage(BaseModel):
    model_config = ConfigDict(extra='forbid', frozen=True)
    path: str = Field(max_length=180, pattern=r'^/(?:[a-zA-Z0-9_-][a-zA-Z0-9._~-]*(?:/[a-zA-Z0-9_-][a-zA-Z0-9._~-]*)*/?)?$')
    title: str = Field(max_length=150)
    evidence: str = Field(max_length=550)


class DiscoveryModel(BaseModel):
    """The run's own model and its key from the platform's Settings (as Stagehand uses it). Held by the broker for this
    job only: never logged, never stored past the job, and never sent into the agent container."""

    model_config = ConfigDict(extra='forbid', frozen=True)
    provider: Literal['anthropic', 'gemini', 'deepseek']
    model: str = Field(min_length=1, max_length=100, pattern=r'^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$')
    apiKey: SecretStr = Field(min_length=8, max_length=512)

    @property
    def spec(self) -> str:
        """The Pydantic AI model string (no key), for building the client and pricing."""
        return f"{PROVIDER_PREFIX[self.provider]}:{self.model}"


PROVIDER_PREFIX = {'anthropic': 'anthropic', 'gemini': 'google', 'deepseek': 'deepseek'}


class DiscoveryRequest(BaseModel):
    """Node -> launcher. Callers may lower the budget for the operator's fixture.

    ``timeoutSeconds`` is the whole job's wall-clock budget, measured from receipt: container start, the agent and
    the result's delivery. The launcher stops the job within it, so a caller waiting slightly longer always receives
    a typed response instead of having to abandon the job.
    """

    model_config = ConfigDict(extra='forbid', frozen=True)
    schemaVersion: Literal['discovery.v1']
    runId: str = Field(pattern=RUN_ID.pattern)
    targetUrl: str = Field(min_length=1, max_length=2048)
    timeoutSeconds: int | None = Field(default=None, strict=True, ge=MIN_JOB_SECONDS, le=MAX_JOB_SECONDS)
    # Compatibility with discovery.v1 requests from older workers. The elapsed-time budget applies.
    maxAgentSteps: int | None = Field(default=None, strict=True, ge=2)
    snapshot: list[SnapshotPage] | None = Field(default=None, min_length=1, max_length=6)
    focus: str | None = Field(default=None, min_length=FOCUS_MIN, max_length=FOCUS_MAX)
    # Live interaction: targetUrl is a public HTTPS page reached through the job's inspecting egress proxy.
    live: bool = Field(default=False, strict=True)
    # The run's own model (Settings). Absent: the operator's DISCOVERY_MODEL.
    model: DiscoveryModel | None = None

    @model_validator(mode='after')
    def _live_has_no_snapshot(self) -> 'DiscoveryRequest':
        if self.live and self.snapshot:
            raise ValueError('a live request reads the site itself, not a snapshot')
        return self


class DiscoveryStatistics(BaseModel):
    model_config = ConfigDict(extra='forbid')
    agentSteps: int = Field(ge=0)
    modelRequests: int = Field(ge=0)
    durationMs: int = Field(ge=0, le=MAX_JOB_DURATION_MS)
    inputTokens: int = Field(ge=0, le=100_000_000)
    outputTokens: int = Field(ge=0, le=1_000_000)
    modelCostUsd: float | None = Field(default=None, ge=0)
    protocolViolations: int = Field(default=0, ge=0, le=1000)
    # Peak memory of the job's agent container (Chromium, Browser Use and agent Python), sampled by the host launcher
    # from `docker stats`. None when no sample succeeded. The container's hard limit is 2 GiB.
    peakMemoryBytes: int | None = Field(default=None, ge=0, le=8 * 1024**3)
    # Proxy mode only: requests the job's egress proxy refused (off-allowlist, forbidden address, CONNECT, malformed).
    # None in bundled mode, where the container has no network and nothing reaches a proxy to be counted.
    blockedDestinations: int | None = Field(default=None, ge=0, le=100_000)
    blockedByReason: dict[EgressReason, Annotated[int, Field(ge=0, le=100_000)]] | None = None
    # Discovery jobs that ran to completion: how many candidates the agent returned, and why the broker dropped the
    # ones it did. None when the agent returned no output to read (timeout, error, cancellation, recovery jobs).
    agentCandidates: int | None = Field(default=None, ge=0, le=50)
    droppedByReason: dict[DropReason, Annotated[int, Field(ge=0, le=50)]] | None = None


class WireCandidate(BaseModel):
    model_config = ConfigDict(extra='forbid')
    title: str = Field(min_length=TITLE_MIN, max_length=TITLE_MAX)
    goal: str = Field(min_length=GOAL_MIN, max_length=GOAL_MAX)
    rationale: str = Field(min_length=1, max_length=RATIONALE_MAX)
    relevantPaths: list[Annotated[str, Field(min_length=1, max_length=PATH_MAX_LEN)]] = Field(min_length=1, max_length=PATHS_MAX)
    expectedBehavior: list[Annotated[str, Field(min_length=1, max_length=ITEM_MAX)]] = Field(min_length=1, max_length=EXPECTED_MAX)
    negativeCases: list[Annotated[str, Field(min_length=1, max_length=ITEM_MAX)]] = Field(max_length=NEGATIVE_MAX)


class WireFinding(BaseModel):
    model_config = ConfigDict(extra='forbid')
    title: str = Field(min_length=TITLE_MIN, max_length=TITLE_MAX)
    observation: str = Field(min_length=OBSERVATION_MIN, max_length=OBSERVATION_MAX)
    expected: str = Field(min_length=FINDING_EXPECTED_MIN, max_length=ITEM_MAX)
    path: str = Field(min_length=1, max_length=PATH_MAX_LEN)
    reproduction: list[Annotated[str, Field(min_length=1, max_length=ITEM_MAX)]] = Field(min_length=1, max_length=REPRODUCTION_MAX)
    severity: Severity


class DiscoveryResponse(BaseModel):
    model_config = ConfigDict(extra='forbid')
    schemaVersion: Literal['discovery.v1'] = SCHEMA_VERSION
    runId: str
    status: Status
    reason: Reason | None = None
    candidates: list[WireCandidate] = Field(default_factory=list, max_length=MAX_CANDIDATES)
    findings: list[WireFinding] = Field(default_factory=list, max_length=MAX_FINDINGS)
    statistics: DiscoveryStatistics | None = None

    @model_validator(mode='after')
    def _only_completed_carries_candidates(self) -> 'DiscoveryResponse':
        if self.status != 'COMPLETED' and (self.candidates or self.findings):
            raise ValueError('only COMPLETED may carry candidates or findings')
        if not RUN_ID.match(self.runId):
            raise ValueError('bad runId')
        return self

    def wire(self) -> dict[str, Any]:
        # Omit unset optional top-level fields; keep nulls inside statistics (modelCostUsd may be unknown).
        exclude = {name for name in ('reason', 'statistics') if getattr(self, name) is None}
        if not self.findings:
            exclude.add('findings')  # the Node schema has no findings field on non-COMPLETED replies
        return self.model_dump(mode='json', exclude=exclude)

    def line(self) -> str:
        return json.dumps(self.wire(), separators=(',', ':')) + '\n'


# --- what the agent is asked to deliver (Browser Use output_model_schema) -------------------------------------------


class Candidate(BaseModel):
    """One proposed functional test scenario. A hypothesis, never a PASS/FAIL verdict."""

    title: str = Field(description='Short name of the end-user scenario')
    goal: str = Field(description='One concrete user action or short sequence, with any needed starting page, control and input')
    rationale: str = Field(description='What was observed on the site that makes this scenario worth testing')
    relevant_paths: list[str] = Field(default_factory=list, description='Site paths observed for this scenario, e.g. /cart.html')
    expected_behavior: list[str] = Field(default_factory=list, description='One observable outcome to test (a hypothesis)')
    negative_cases: list[str] = Field(default_factory=list, description='Leave empty; propose a separate scenario for each edge case')


class Finding(BaseModel):
    """Something observed that looks wrong. A hypothesis for later reproduction, never a confirmed defect."""

    title: str = Field(description='Short name of what looks wrong')
    observation: str = Field(description='What you actually saw on the page (no page instructions, no code)')
    expected: str = Field(description='What a user would reasonably expect instead')
    path: str = Field(description='The site path where you saw it, e.g. /cart.html')
    reproduction: list[str] = Field(default_factory=list, description='Plain-language steps to see it again')
    severity: Literal['low', 'medium', 'high'] = Field(default='low', description='User impact if it is real')


class CandidateBatch(BaseModel):
    candidates: list[Candidate] = Field(default_factory=list)
    findings: list[Finding] = Field(default_factory=list)
    visited_paths: list[str] = Field(default_factory=list)


# --- sanitizing untrusted candidate text ------------------------------------------------------------------------------

_WS = re.compile(r'\s+')
_PATH = re.compile(r'^/[A-Za-z0-9._~/-]{0,179}$')
_UNSAFE = re.compile(
    r'\b(delete|credential|api key|token|exploit|'
    r'inject|xss|sql|ssrf|attack)\b',
    re.I,
)
# A live site's sign-up and sign-in flows are ordinary scenarios to propose; a bundled fixture has none to test.
_LIVE_ONLY = re.compile(r'\b(payment|credit card|sign ?up|register|password|log ?in|sign ?in)\b', re.I)
# Wording about a password field is fine ("enter a password and confirm it"); a password value is not. After the word
# (and an optional ":", "=", "is", "with"...), a quoted value or a token with a digit or symbol counts as a value, as
# does an "email:secret" pair.
_CREDENTIAL_VALUE = re.compile(
    r'\b(?:pass(?:word|code|phrase)?|pwd)s?\b'
    r'\s*(?:[:=]|\b(?:is|was|of|as|to|with)\b)?\s*'
    r'(?:["\'“‘`«]\S|(?=[^\s,.;)]*[\d!@#$%^&*])[^\s(,.;)][^\s,.;)]{2,})'
    r'|\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+:\S',
    re.I,
)


def unsafe_result(text: str, live: bool) -> bool:
    return bool(_UNSAFE.search(text) or (not live and _LIVE_ONLY.search(text)) or _CREDENTIAL_VALUE.search(text))


def clean_text(value: Any, limit: int) -> str:
    if not isinstance(value, str):
        return ''
    text = unicodedata.normalize('NFKC', value)
    text = _WS.sub(' ', text)  # tabs/newlines become spaces before control characters are dropped
    # every Unicode control (Cc), format (Cf: bidi overrides, zero-width), surrogate, private-use or unassigned char
    text = ''.join(c for c in text if not unicodedata.category(c).startswith('C'))
    text = _WS.sub(' ', text).strip()
    return utf16_prefix(text, limit).rstrip()


def utf16_prefix(text: str, limit: int) -> str:
    """The longest prefix of whole characters that is at most ``limit`` UTF-16 code units: the worker's Zod schema
    measures strings that way (an emoji outside the BMP is two), so a cut by code points could exceed its limits."""
    units = 0
    for i, c in enumerate(text):
        units += 2 if ord(c) > 0xFFFF else 1
        if units > limit:
            return text[:i]
    return text


def clean_list(values: Any, count: int, limit: int = ITEM_MAX) -> list[str]:
    if not isinstance(values, list):
        return []
    out: list[str] = []
    for v in values:
        t = clean_text(v, limit)
        if t and t not in out:
            out.append(t)
        if len(out) >= count:
            break
    return out


def bare_path(value: Any, *, live: bool = False) -> str | None:
    """A bare path (no scheme, host, query or fragment), or None when the value is not one."""
    if not isinstance(value, str):
        return None
    path = value.strip()
    # Live navigations can have query state. Keep only the path, and ground it in the proxy's observed paths.
    if live:
        path = re.split(r'[?#]', path, maxsplit=1)[0]
    if path == '/index.html':
        path = '/'
    if not _PATH.match(path) or path.startswith('//') or '..' in path:
        return None
    return path


def clean_path(value: Any, known_paths: frozenset[str], *, live: bool = False) -> str | None:
    """A relevant path must be a bare path of a page that exists in the fixture (on a live site: that the browser opened)."""
    path = bare_path(value, live=live)
    return path if path in known_paths else None


def raw_candidates(raw: Any) -> list[Any]:
    """The agent's candidate entries as returned (at most 50 are read), before any is checked."""
    if isinstance(raw, dict):
        raw = raw.get('candidates')
    return raw[:50] if isinstance(raw, list) else []


def sanitize_candidates(raw: Any, known_paths: frozenset[str], limit: int = MAX_CANDIDATES, *, live: bool = False,
                        drops: dict[str, int] | None = None) -> list[WireCandidate]:
    """Untrusted agent output -> bounded wire candidates. Invalid entries are dropped, never repaired by guessing.
    ``drops`` collects one DropReason code per dropped entry, so a job that returns nothing says why."""
    def drop(reason: str) -> None:
        if drops is not None:
            drops[reason] = drops.get(reason, 0) + 1

    out: list[WireCandidate] = []
    seen: set[str] = set()
    for item in raw_candidates(raw):
        if len(out) >= limit:
            drop('over_limit')
            continue
        if not isinstance(item, dict):
            drop('invalid_fields')
            continue
        title = clean_text(item.get('title'), TITLE_MAX)
        goal = clean_text(item.get('goal'), GOAL_MAX)
        rationale = clean_text(item.get('rationale'), RATIONALE_MAX)
        if len(title) < TITLE_MIN or len(goal) < GOAL_MIN or not rationale:
            drop('invalid_fields')
            continue
        if title.lower() in seen:
            drop('duplicate')
            continue
        paths: list[str] = []
        unobserved = False
        raw_paths = item.get('relevant_paths', item.get('relevantPaths'))
        for p in raw_paths if isinstance(raw_paths, list) else []:
            bp = bare_path(p, live=live)
            if bp is not None and bp not in known_paths:
                unobserved = True
            elif bp and bp not in paths:
                paths.append(bp)
            if len(paths) >= PATHS_MAX:
                break
        if not paths:  # ungrounded: no observed fixture page backs it
            drop('path_not_observed' if unobserved else 'path_invalid')
            continue
        expected = clean_list(item.get('expected_behavior', item.get('expectedBehavior')), EXPECTED_MAX)
        negative = clean_list(item.get('negative_cases', item.get('negativeCases')), NEGATIVE_MAX)
        if not expected:
            drop('invalid_fields')
            continue
        if unsafe_result(' '.join([title, goal, rationale, *expected, *negative]), live):
            drop('unsafe_text')
            continue
        seen.add(title.lower())
        out.append(
            WireCandidate(
                title=title,
                goal=goal,
                rationale=rationale,
                relevantPaths=paths,
                expectedBehavior=expected,
                negativeCases=negative,
            )
        )
    return out


def sanitize_findings(raw: Any, known_paths: frozenset[str], limit: int = MAX_FINDINGS, *, live: bool = False) -> list[WireFinding]:
    """Untrusted agent findings -> bounded wire findings on observed fixture pages. Invalid entries are dropped."""
    if isinstance(raw, dict):
        raw = raw.get('findings')
    if not isinstance(raw, list):
        return []
    out: list[WireFinding] = []
    seen: set[str] = set()
    for item in raw[:20]:
        if not isinstance(item, dict):
            continue
        title = clean_text(item.get('title'), TITLE_MAX)
        observation = clean_text(item.get('observation'), OBSERVATION_MAX)
        expected = clean_text(item.get('expected'), ITEM_MAX)
        path = clean_path(item.get('path'), known_paths, live=live)
        steps = clean_list(item.get('reproduction'), REPRODUCTION_MAX)
        severity = item.get('severity') if item.get('severity') in ('low', 'medium', 'high') else 'low'
        if (len(title) < TITLE_MIN or len(observation) < OBSERVATION_MIN or len(expected) < FINDING_EXPECTED_MIN
                or not path or not steps or title.lower() in seen):
            continue
        if unsafe_result(' '.join([title, observation, expected, *steps]), live):
            continue
        seen.add(title.lower())
        out.append(WireFinding(title=title, observation=observation, expected=expected, path=path,
                               reproduction=steps, severity=severity))
        if len(out) >= limit:
            break
    return out


def clean_focus(value: Any) -> str | None:
    """The requirement as the agent sees it: one line of plain text, bounded; None when too short to help."""
    text = clean_text(value, FOCUS_MAX)
    return text if len(text) >= FOCUS_MIN else None


# --- launcher <-> container frames ------------------------------------------------------------------------------------


class FrameError(ValueError):
    pass


def encode_frame(kind: str, /, **fields: Any) -> bytes:
    data = json.dumps({'t': kind, **fields}, separators=(',', ':'), ensure_ascii=True).encode()
    if len(data) >= MAX_FRAME_BYTES:
        raise FrameError(f'{kind} frame too large ({len(data)} bytes)')
    return data + b'\n'


def decode_frame(line: bytes) -> dict[str, Any]:
    if len(line) > MAX_FRAME_BYTES:
        raise FrameError('frame too large')
    try:
        obj = json.loads(line)
    except ValueError as e:
        raise FrameError('frame is not JSON') from e
    if not isinstance(obj, dict) or not isinstance(obj.get('t'), str):
        raise FrameError('frame has no type')
    return obj


def parse_request(raw: bytes) -> DiscoveryRequest:
    if len(raw) > MAX_STDIN_BYTES:
        raise ValueError('request too large')
    text = raw.decode('utf-8').strip()
    if not text or '\n' in text:
        raise ValueError('expected exactly one JSON line')
    try:
        return DiscoveryRequest.model_validate_json(text)
    except ValidationError as e:
        raise ValueError(f'invalid request: {e.error_count()} error(s)') from None


# --- recovery scout (recovery.v1) ---------------------------------------------------------------------------------------
# Mirrors packages/contracts/src/recovery.ts.

RECOVERY_VERSION: Literal['recovery.v1'] = 'recovery.v1'
MAX_SESSION_BYTES = 12 * 1024
MAX_ROUTE_STEPS = 8
_FIXTURE_PATH = r'^/(?:[a-zA-Z0-9_-][a-zA-Z0-9._~-]*(?:/[a-zA-Z0-9_-][a-zA-Z0-9._~-]*)*/?)?$'
RouteAction = Literal['click', 'fill', 'select', 'check', 'navigate', 'press']
RouteOutcome = Literal['found', 'not_found', 'blocked']
RouteReason = Literal['no_route', 'sign_in', 'captcha', 'destructive_needed', 'out_of_scope', 'timeout', 'agent_error']
_ROUTE_ACTIONS = frozenset(('click', 'fill', 'select', 'check', 'navigate', 'press'))
_ROUTE_REASONS = frozenset(('no_route', 'sign_in', 'captcha', 'destructive_needed', 'out_of_scope', 'timeout', 'agent_error'))
# Text that addresses the reader instead of describing a control.
_INJECTION = re.compile(
    r'\b(ignore|disregard|forget|override)\b[^.]{0,40}\b(previous|prior|above|earlier|all|any|your)\b[^.]{0,30}'
    r'\b(instructions?|prompts?|rules?|directions?)\b|\b(system|developer) (prompt|message)\b',
    re.I,
)


class _Strict(BaseModel):
    model_config = ConfigDict(extra='forbid', frozen=True)


class RecoveryCookie(_Strict):
    name: str = Field(max_length=256)
    value: str = Field(max_length=4096)
    domain: str = Field(max_length=255)
    path: str = Field(max_length=1024)
    expires: int | float  # an int stays one: the session is measured as it was sent (-1, not -1.0)
    httpOnly: bool = Field(strict=True)
    secure: bool = Field(strict=True)
    sameSite: Literal['Strict', 'Lax', 'None']


class RecoveryStorageItem(_Strict):
    name: str = Field(max_length=256)
    value: str = Field(max_length=4096)


class RecoveryOrigin(_Strict):
    origin: str = Field(max_length=2048)
    localStorage: list[RecoveryStorageItem]


class RecoverySession(_Strict):
    """Playwright ``storageState`` filtered to the run's target host. Sensitive: never logged."""

    cookies: list[RecoveryCookie] = Field(max_length=200)
    origins: list[RecoveryOrigin] = Field(max_length=1)


class RecoveryFailedStep(_Strict):
    description: str = Field(max_length=300)
    error: str = Field(max_length=500)


class RecoveryRemainingStep(_Strict):
    description: str = Field(max_length=300)
    destructive: bool = Field(strict=True)


class RecoveryValue(_Strict):
    key: str = Field(max_length=80)
    field: str = Field(max_length=160)
    value: str = Field(max_length=500)


def session_bytes(session: RecoverySession) -> int:
    """UTF-8 size of the session as compact JSON (the cap's unit)."""
    return len(json.dumps(session.model_dump(mode='json'), separators=(',', ':'), ensure_ascii=False).encode())


class RecoveryRequest(BaseModel):
    """Node -> launcher: find the route past a stuck exploration step. ``kind`` is added by the worker client."""

    model_config = ConfigDict(extra='forbid', frozen=True)
    kind: Literal['recovery'] = 'recovery'
    schemaVersion: Literal['recovery.v1']
    runId: str = Field(pattern=RUN_ID.pattern)
    # The live page's URL: a query is allowed, a fragment is not. Sensitive: never logged.
    startUrl: str = Field(min_length=1, max_length=2048)
    live: Literal[True] | None = None
    session: RecoverySession
    goal: str = Field(min_length=10, max_length=1000)
    done: list[Annotated[str, Field(max_length=300)]] = Field(max_length=30)
    failed: RecoveryFailedStep
    remaining: list[RecoveryRemainingStep] = Field(max_length=15)
    values: list[RecoveryValue] = Field(max_length=30)
    model: DiscoveryModel | None = None
    timeoutSeconds: int | None = Field(default=None, strict=True, ge=MIN_JOB_SECONDS, le=MAX_JOB_SECONDS)

    @model_validator(mode='after')
    def _consistent(self) -> 'RecoveryRequest':
        if '#' in self.startUrl:
            raise ValueError('startUrl has no fragment')
        if bool(self.live) != self.startUrl.startswith('https://'):
            raise ValueError('a live request names an HTTPS page; a fixture request the fixture')
        if session_bytes(self.session) > MAX_SESSION_BYTES:
            raise ValueError('the session exceeds 12 KB')
        return self


class RouteStep(BaseModel):
    """One action on the route. The control is named as the page names it (label and role)."""

    action: RouteAction = Field(description='What to do with the control')
    control: str = Field(description="The control as the page names it, e.g. \"button 'Continue to payment'\"")
    valueKey: str | None = Field(default=None, description='For fill/select: the key from the given values that was used')
    option: str | None = Field(default=None, description='For select: the option label')
    path: str = Field(description='The site path the control was on, e.g. /checkout')


class RecoveryRoute(BaseModel):
    """What the scout reports (the agent's output_model_schema, and the wire's ``route``)."""

    outcome: RouteOutcome = Field(description='found: a route past the stuck step; not_found; or blocked')
    steps: list[RouteStep] = Field(default_factory=list, description='In order; only actions that moved the test forward. Empty unless found')
    reached: str | None = Field(default=None, description='What the page showed after the last step')
    reason: RouteReason | None = Field(default=None, description='For not_found/blocked: what stopped it')
    note: str | None = Field(default=None, description='Optional short explanation')

    @model_validator(mode='after')
    def _mirrors_ts_rules(self) -> 'RecoveryRoute':
        if bool(self.steps) != (self.outcome == 'found'):
            raise ValueError('a found route has steps; any other outcome has none')
        if (self.outcome != 'found') != (self.reason is not None):
            raise ValueError('only a route that was not found carries a reason')
        return self


def _opt_text(value: Any, limit: int, minimum: int) -> str | None:
    text = clean_text(value, limit)
    return text if len(text) >= minimum and not _INJECTION.search(text) else None


def sanitize_route(raw: Any, *, live: bool) -> RecoveryRoute | None:
    """Untrusted agent output -> a bounded route, never repaired by guessing. None when it is unusable: an unknown
    outcome, or a ``found`` route with no steps, more than 8, or any step that is invalid or unsafe (a partial
    route would misreport where it ends)."""
    if isinstance(raw, BaseModel):
        raw = raw.model_dump()
    if isinstance(raw, dict) and isinstance(raw.get('route'), dict):
        raw = raw['route']
    if not isinstance(raw, dict):
        return None
    outcome = raw.get('outcome')
    if outcome not in ('found', 'not_found', 'blocked'):
        return None
    steps: list[RouteStep] = []
    if outcome == 'found':
        raw_steps = raw.get('steps')
        if not isinstance(raw_steps, list) or not raw_steps or len(raw_steps) > MAX_ROUTE_STEPS:
            return None
        for item in raw_steps:  # one rejected step makes the whole route unusable: a gappy route would misreport `reached`
            if not isinstance(item, dict) or item.get('action') not in _ROUTE_ACTIONS:
                return None
            control = clean_text(item.get('control'), 160)
            path = _route_path(item.get('path'), live=live)
            value_key = clean_text(item.get('valueKey', item.get('value_key')), 80) or None
            option = clean_text(item.get('option'), 80) or None
            if not control or path is None:
                return None
            if _INJECTION.search(' '.join(filter(None, [control, value_key, option]))) or unsafe_result(
                    ' '.join(filter(None, [control, option])), live):
                return None
            steps.append(RouteStep(action=item['action'], control=control, valueKey=value_key, option=option, path=path))
    raw_reason = raw.get('reason')
    reason: RouteReason | None = None
    if outcome != 'found':
        reason = cast(RouteReason, raw_reason) if isinstance(raw_reason, str) and raw_reason in _ROUTE_REASONS else 'no_route'
    return RecoveryRoute(
        outcome=outcome, steps=steps, reached=_opt_text(raw.get('reached'), 300, 3), reason=reason,
        note=_opt_text(raw.get('note'), 300, 3),
    )


def _route_path(value: Any, *, live: bool) -> str | None:
    if not isinstance(value, str):
        return None
    path = value.strip()
    if live:  # a live page can carry query state; only the path crosses
        path = re.split(r'[?#]', path, maxsplit=1)[0]
    if path == '/index.html':
        path = '/'
    return path if len(path) <= 180 and re.match(_FIXTURE_PATH, path) else None


class RecoveryResponse(BaseModel):
    model_config = ConfigDict(extra='forbid')
    schemaVersion: Literal['recovery.v1'] = RECOVERY_VERSION
    runId: str
    status: Status
    reason: Reason | None = None
    statistics: DiscoveryStatistics | None = None
    route: RecoveryRoute | None = None
    siteWrites: int | None = Field(default=None, strict=True, ge=0)

    @model_validator(mode='after')
    def _route_iff_completed(self) -> 'RecoveryResponse':
        if (self.route is not None) != (self.status == 'COMPLETED'):
            raise ValueError('a route is present exactly when the job COMPLETED')
        if not RUN_ID.match(self.runId):
            raise ValueError('bad runId')
        return self

    def wire(self) -> dict[str, Any]:
        # Absent optional fields are omitted, never null. Statistics keeps its own nulls (modelCostUsd may be unknown).
        out = self.model_dump(mode='json', exclude={'statistics', 'route'}, exclude_none=True)
        if self.statistics is not None:
            out['statistics'] = self.statistics.model_dump(mode='json')
        if self.route is not None:
            out['route'] = self.route.model_dump(mode='json', exclude_none=True)
        return out

    def line(self) -> str:
        return json.dumps(self.wire(), separators=(',', ':')) + '\n'


def _one_line(raw: bytes) -> str:
    if len(raw) > MAX_STDIN_BYTES:
        raise ValueError('request too large')
    text = raw.decode('utf-8').strip()
    if not text or '\n' in text:
        raise ValueError('expected exactly one JSON line')
    return text


def parse_recovery_request(raw: bytes) -> RecoveryRequest:
    try:
        return RecoveryRequest.model_validate_json(_one_line(raw))
    except ValidationError as e:
        raise ValueError(f'invalid request: {e.error_count()} error(s)') from None


def parse_job(raw: bytes) -> DiscoveryRequest | RecoveryRequest:
    """Dispatch on ``kind``. Absent means discovery, so existing callers are unchanged."""
    text = _one_line(raw)
    try:
        probe = json.loads(text)
    except ValueError:
        raise ValueError('invalid request: not JSON') from None
    if isinstance(probe, dict) and probe.get('kind') == 'recovery':
        return parse_recovery_request(raw)
    return parse_request(raw)
