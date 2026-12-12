import json
import asyncio
from pathlib import Path

import pytest

from discovery_service.launcher import Config, discover, docker_args
from discovery_service.policy import match_target
from discovery_service.protocol import DiscoveryRequest


def test_docker_args_isolation():
    cfg = Config(fixture_url='http://127.0.0.1:4599/', model='scripted')
    args = docker_args(cfg, match_target(cfg.fixture_url, cfg.fixture_url), 'n', 0)
    joined = ' '.join(args)
    for flag in ('--network none', '--read-only', '--cap-drop ALL', '--security-opt no-new-privileges',
                 '--user 10001:10001', '--pids-limit', '--memory 2g', '--rm', '--pull never'):
        assert flag in joined
    envs = [args[i + 1] for i, a in enumerate(args) if a == '-e']
    assert all(e.split('=')[0] in {'HOME', 'TMPDIR', 'ANONYMIZED_TELEMETRY', 'BH_TELEMETRY', 'BROWSER_USE_UPDATE_CHECK',
                                   'PYTHONDONTWRITEBYTECODE'} for e in envs)
    assert not any(a.startswith(('--env-file', '-v', '--volume', '--mount', '--privileged', '--network=host')) for a in args)
    assert '--add-host' not in args


def test_hostname_alias():
    cfg = Config(fixture_url='http://fixture.test:8080/', model='scripted')
    args = docker_args(cfg, match_target(cfg.fixture_url, cfg.fixture_url), 'n', 0)
    assert 'fixture.test:127.0.0.1' in args


def test_mismatched_target_blocked_before_docker():
    cfg = Config(fixture_url='http://127.0.0.1:4599/', model='scripted', docker='/nonexistent/docker')
    req = DiscoveryRequest(schemaVersion='discovery.v1', runId='r1', targetUrl='http://example.com/')
    resp, stats = asyncio.run(discover(req, cfg))
    assert resp.status == 'BLOCKED' and resp.candidates == [] and stats['reason'] == 'target_not_allowed'


def test_unconfigured_model_blocked():
    cfg = Config(fixture_url='http://127.0.0.1:4599/', model='', docker='/nonexistent/docker')
    req = DiscoveryRequest(schemaVersion='discovery.v1', runId='r1', targetUrl='http://127.0.0.1:4599/')
    resp, stats = asyncio.run(discover(req, cfg))
    assert resp.status == 'BLOCKED' and stats['reason'] == 'model_not_configured'


def test_docker_missing_fails_cleanly():
    cfg = Config(fixture_url='http://127.0.0.1:4599/', model='scripted', docker='/nonexistent/docker')
    req = DiscoveryRequest(schemaVersion='discovery.v1', runId='r1', targetUrl='http://127.0.0.1:4599/')
    resp, stats = asyncio.run(discover(req, cfg))
    assert resp.status == 'FAILED' and stats['reason'] == 'docker_unavailable'


def _fake_docker(tmp_path, body: str):
    script = tmp_path / 'docker'
    script.write_text('#!/bin/sh\n' + body)
    script.chmod(0o755)
    return str(script)


def test_container_removal_does_not_block_the_event_loop(tmp_path):
    from discovery_service.launcher import remove_container

    slow = Config('http://127.0.0.1:4599/', 'scripted', docker=_fake_docker(tmp_path, 'sleep 0.6\nexit 0\n'))

    async def scenario():
        ticks = 0

        async def ticker():
            nonlocal ticks
            while True:
                await asyncio.sleep(0.01)
                ticks += 1

        task = asyncio.ensure_future(ticker())
        removed = await remove_container(slow, 'vtp-discovery-x')
        task.cancel()
        return removed, ticks

    removed, ticks = asyncio.run(scenario())
    assert removed is True
    assert ticks >= 20  # the loop kept serving other work while Docker removed the container


def test_container_removal_is_verified(tmp_path, monkeypatch):
    from discovery_service.launcher import remove_container

    monkeypatch.setattr('discovery_service.launcher.CLEANUP_TIMEOUT_S', 1.0)

    gone = Config('http://127.0.0.1:4599/', 'scripted',
                  docker=_fake_docker(tmp_path, 'echo "Error: No such container: x" >&2\nexit 1\n'))
    assert asyncio.run(remove_container(gone, 'x')) is True
    (tmp_path / 'docker').unlink()
    broken = Config('http://127.0.0.1:4599/', 'scripted', docker=_fake_docker(tmp_path, 'echo "daemon error" >&2\nexit 1\n'))
    assert asyncio.run(remove_container(broken, 'x')) is False  # never confirmed gone within the bound
    (tmp_path / 'docker').unlink()
    # Docker's own --rm removal is in progress: wait until the container is gone.
    racing = Config('http://127.0.0.1:4599/', 'scripted', docker=_fake_docker(tmp_path, (
        'if [ "$1" = rm ]; then echo "Error: removal of container x is already in progress" >&2; exit 1; fi\n'
        'echo "Error: No such object: x" >&2\nexit 1\n')))
    assert asyncio.run(remove_container(racing, 'x')) is True
    assert asyncio.run(remove_container(Config('http://127.0.0.1:4599/', 'scripted', docker='/nonexistent/docker'), 'x')) is False


def test_caller_budget_bounds_the_agent_and_the_whole_job(tmp_path):
    import time

    from discovery_service.broker import Broker, make_model
    from discovery_service.launcher import DELIVERY_MARGIN_S, STARTUP_RESERVE_S, Session

    cfg = Config('http://127.0.0.1:4599/', 'scripted')
    target = match_target(cfg.fixture_url, cfg.fixture_url)
    request = DiscoveryRequest(schemaVersion='discovery.v1', runId='r1', targetUrl=cfg.fixture_url, timeoutSeconds=60)
    session = Session(cfg, request, target, Broker(make_model('scripted')), deadline=time.monotonic() + 60)
    assert 60 - STARTUP_RESERVE_S - DELIVERY_MARGIN_S - 1 <= session.agent_timeout() <= 60 - STARTUP_RESERVE_S - DELIVERY_MARGIN_S
    assert Session(cfg, request, target, Broker(make_model('scripted')), deadline=time.monotonic() + 3).agent_timeout() == 5
    assert Session(cfg, request, target, Broker(make_model('scripted'))).agent_timeout() == 480
    extended = Session(cfg, request, target, Broker(make_model('scripted')), deadline=time.monotonic() + 360)
    assert 349 <= extended.agent_timeout() <= 350


def test_a_hung_container_ends_at_the_caller_budget_as_a_hard_deadline(tmp_path):
    import time

    log = tmp_path / 'calls'
    docker = _fake_docker(tmp_path, f'echo "$1" >> {log}\nif [ "$1" = run ]; then exec sleep 30; fi\nexit 0\n')
    cfg = Config('http://127.0.0.1:4599/', 'scripted', docker=docker)
    # Below the wire minimum on purpose: the budget is what is under test, not request validation.
    request = DiscoveryRequest.model_construct(schemaVersion='discovery.v1', runId='r1', targetUrl=cfg.fixture_url,
                                               timeoutSeconds=1, maxAgentSteps=None)
    started = time.monotonic()
    response, stats = asyncio.run(discover(request, cfg))
    elapsed = time.monotonic() - started
    assert response.status == 'FAILED' and response.reason == 'hard_deadline' and stats['reason'] == 'hard_deadline'
    assert response.wire()['reason'] == 'hard_deadline'
    assert elapsed < 8
    assert stats['cleanup'] == 'ok' and 'rm' in log.read_text().split()


def test_docker_memory_usage_parsing():
    from discovery_service.launcher import parse_memory_usage

    assert parse_memory_usage('123.5MiB / 2GiB') == int(123.5 * 1024**2)
    assert parse_memory_usage('1.2GiB / 2GiB') == int(1.2 * 1024**3)
    assert parse_memory_usage('512KiB / 2GiB') == 512 * 1024
    assert parse_memory_usage('900MB / 2GB') == 900 * 1000**2
    assert parse_memory_usage('0B / 0B') == 0
    for bad in ('', '--', 'lots / 2GiB', '12XB / 1GiB', '-1MiB / 2GiB'):
        assert parse_memory_usage(bad) is None


def test_the_launcher_samples_the_agent_containers_peak_memory(tmp_path, monkeypatch):
    """Host-side samples of the job's own container; the peak (not the last value) is reported."""
    monkeypatch.setattr('discovery_service.launcher.MEMORY_SAMPLE_INTERVAL_S', 0.05)
    from discovery_service.broker import Broker, make_model
    from discovery_service.launcher import Session

    counter = tmp_path / 'n'
    counter.write_text('0')
    docker = _fake_docker(tmp_path, (
        f'n=$(cat {counter}); n=$((n+1)); echo $n > {counter}\n'
        'case $n in 1) echo "100MiB / 2GiB";; 2) echo "300MiB / 2GiB";; *) echo "200MiB / 2GiB";; esac\n'
    ))
    cfg = Config('http://127.0.0.1:4599/', 'scripted', docker=docker)
    request = DiscoveryRequest(schemaVersion='discovery.v1', runId='r1', targetUrl=cfg.fixture_url)
    session = Session(cfg, request, match_target(cfg.fixture_url, cfg.fixture_url), Broker(make_model('scripted')))

    async def scenario():
        task = asyncio.ensure_future(session._sample_memory())
        await asyncio.sleep(0.5)
        task.cancel()

    asyncio.run(scenario())
    assert session.peak_memory == 300 * 1024**2


def test_grounding_stays_inside_the_requested_fixture():
    from discovery_service.launcher import SITE_DIR, scoped_paths, to_response
    from discovery_service.policy import fixture_paths

    known = fixture_paths(SITE_DIR)
    museum = scoped_paths(known, '/benchmark/museum/index.html')
    assert museum and all(path.startswith('/benchmark/museum/') for path in museum)
    assert '/cart.html' not in museum and '/benchmark/library/index.html' not in museum
    assert scoped_paths(known, '/') == known  # the shop at / keeps the whole site
    idea = {'title': 'Cart totals', 'goal': 'A shopper sees a correct cart total.', 'rationale': 'Seen on the cart page.',
            'expected_behavior': ['The total is the sum of the lines'], 'negative_cases': []}
    outcome = {'status': 'completed', 'success': True, 'output': {'candidates': [
        {**idea, 'relevant_paths': ['/cart.html']},
        {**idea, 'title': 'Exhibit navigation', 'relevant_paths': ['/benchmark/museum/exhibit.html']},
    ]}}
    response, _ = to_response('r1', outcome, museum)
    assert [c.title for c in response.candidates] == ['Exhibit navigation']
    response, reason = to_response('r1', {**outcome, 'output': {'candidates': [{**idea, 'relevant_paths': ['/cart.html']}]}}, museum)
    assert response.status == 'PARTIAL' and reason == 'no_valid_candidates'


def test_the_task_names_the_fixture_scope():
    from discovery_service.runner import build_task, path_scope

    assert path_scope('/benchmark/museum/index.html') == '/benchmark/museum/' and path_scope('/') == '/'
    task = build_task('http://127.0.0.1:4599', 'http://127.0.0.1:4599/benchmark/museum/index.html', '/benchmark/museum/')
    assert 'pages under http://127.0.0.1:4599/benchmark/museum/' in task and 'out of scope' in task


def test_agent_memory_is_configurable_within_fixed_choices():
    import pytest
    from discovery_service.launcher import agent_memory

    cfg = Config.from_env({'DISCOVERY_FIXTURE_URL': 'http://127.0.0.1:4599/', 'DISCOVERY_MODEL': 'scripted', 'DISCOVERY_AGENT_MEMORY': '1g'})
    args = docker_args(cfg, match_target(cfg.fixture_url, cfg.fixture_url), 'n', 0)
    assert args[args.index('--memory') + 1] == '1g' and args[args.index('--memory-swap') + 1] == '1g'
    assert Config.from_env({'DISCOVERY_FIXTURE_URL': 'x', 'DISCOVERY_MODEL': 'scripted'}).agent_memory == '2g'
    for bad in ('4g', '64m', 'unlimited', '-1'):
        with pytest.raises(ValueError):
            agent_memory(bad)


# --- recovery jobs -----------------------------------------------------------------------------------------------------

def _recovery_request(**overrides):
    from discovery_service.protocol import RecoveryRequest

    fields = {
        'schemaVersion': 'recovery.v1', 'runId': 'r1', 'startUrl': 'http://127.0.0.1:4599/cart.html?step=promo',
        'session': {
            'cookies': [
                {'name': 'sid', 'value': 'abc', 'domain': '127.0.0.1', 'path': '/', 'expires': -1, 'httpOnly': True,
                 'secure': False, 'sameSite': 'Lax'},
                {'name': 'other', 'value': 'x', 'domain': 'other.example', 'path': '/', 'expires': -1, 'httpOnly': False,
                 'secure': False, 'sameSite': 'Lax'},
            ],
            'origins': [{'origin': 'http://127.0.0.1:4599', 'localStorage': [{'name': 'fixture-cart', 'value': '[]'}]}],
        },
        'goal': 'A shopper applies a promo code in the cart.',
        'done': ["Open the cart page"],
        'failed': {'description': "Click 'Apply promo'", 'error': 'No element matched'},
        'remaining': [{'description': "Click 'Place order'", 'destructive': True},
                      {'description': 'See the discounted total', 'destructive': False}],
        'values': [{'key': 'promo', 'field': 'Promo code', 'value': 'TEA10-SECRET'}],
        'timeoutSeconds': 30,
    }
    fields.update(overrides)
    return RecoveryRequest.model_validate(fields)


def _start_frame(request=None):
    from discovery_service.broker import Broker, make_model
    from discovery_service.launcher import Session, recovery_target

    cfg = Config('http://127.0.0.1:4599/', 'scripted')
    request = request or _recovery_request()
    target = recovery_target(cfg, request.startUrl, bool(request.live))
    return Session(cfg, request, target, Broker(make_model('scripted'))).start_frame()


def test_build_recovery_task_lists_destructive_remaining_as_forbidden():
    from discovery_service.runner import build_recovery_task

    task = build_recovery_task(
        'http://127.0.0.1:4599/cart.html', 'A shopper applies a promo code.', ['Open the cart'],
        {'description': "Click 'Apply'", 'error': 'not found'},
        [{'description': "Click 'Place order'", 'destructive': True}, {'description': 'See the total', 'destructive': False}],
        [], live=False,
    )
    never = [line for line in task.splitlines() if line.startswith('- Never')]
    assert len(never) == 1 and "Click 'Place order'" in never[0]
    assert 'See the total' not in never[0]
    assert 'place an order, pay, delete' in never[0]
    assert 'http://127.0.0.1:4599/cart.html' not in task


def test_build_recovery_task_names_value_keys_not_values():
    from discovery_service.runner import recovery_agent_inputs

    frame = _start_frame()
    task, sensitive = recovery_agent_inputs(frame, 'http://127.0.0.1:4599', 'http://127.0.0.1:4599/cart.html?step=promo', live=False)
    assert "type_secret('promo')" in task and 'Promo code' in task
    assert 'TEA10-SECRET' not in task
    # Browser Use's sensitive_data, scoped to the target origin: the model only ever sees <secret:promo>.
    assert sensitive == {'http://127.0.0.1:4599': {'promo': 'TEA10-SECRET'}}


def test_recovery_start_frame_carries_session_and_no_focus():
    frame = _start_frame()
    assert frame['kind'] == 'recovery'
    assert frame['path'] == '/cart.html' and frame['query'] == 'step=promo'
    assert [c['name'] for c in frame['session']['cookies']] == ['sid']  # filtered to the target host
    assert frame['session']['origins'][0]['localStorage'] == [{'name': 'fixture-cart', 'value': '[]'}]
    assert frame['values'] == [{'key': 'promo', 'field': 'Promo code', 'value': 'TEA10-SECRET'}]
    assert frame['failed'] == {'description': "Click 'Apply promo'", 'error': 'No element matched'}
    assert frame['remaining'][0] == {'description': "Click 'Place order'", 'destructive': True}
    assert 'focus' not in frame and 'snapshot' not in frame


def test_recovery_start_frame_drops_another_origins_storage():
    request = _recovery_request(session={'cookies': [], 'origins': [
        {'origin': 'http://127.0.0.1:4600', 'localStorage': [{'name': 'k', 'value': 'v'}]}]})
    assert _start_frame(request)['session'] == {'cookies': [], 'origins': []}


def _fake_container(tmp_path, result: dict):
    """A docker stand-in: `run` records the start frame and answers with the runner's result frame."""
    (tmp_path / 'result.json').write_text(json.dumps({'t': 'result', 'result': result}) + '\n')
    return _fake_docker(tmp_path, (
        f'if [ "$1" = run ]; then IFS= read -r line; printf "%s\\n" "$line" > {tmp_path / "start.json"}; '
        f'cat {tmp_path / "result.json"}; fi\nexit 0\n'
    ))


def test_recover_maps_agent_timeout_to_timeout_reason(tmp_path):
    from discovery_service.launcher import recover

    cfg = Config('http://127.0.0.1:4599/', 'scripted', docker=_fake_container(tmp_path, {'status': 'timeout', 'steps': 3}))
    response, stats = asyncio.run(recover(_recovery_request(), cfg))
    assert response.status == 'PARTIAL' and response.reason == 'timeout' and response.route is None
    assert stats['reason'] == 'timeout'
    assert json.loads((tmp_path / 'start.json').read_text())['t'] == 'start'
    assert response.wire()['schemaVersion'] == 'recovery.v1'


def _container_gone_during_model_call(tmp_path, monkeypatch, result: dict | None):
    """A docker stand-in whose runner asks for a model reply, then (its own timeout reached) writes its result, if
    any, and exits while the broker is still waiting on the model. The broker's reply then meets a closed pipe
    (ConnectionResetError in production, run_0mxhbynw156f43a357a0af1c2)."""
    from discovery_service.broker import Broker
    from discovery_service.protocol import encode_frame

    frames = encode_frame('model_request', id=1, payload={'messages': []})
    if result is not None:
        frames += encode_frame('result', result=result)
    (tmp_path / 'frames').write_bytes(frames)
    replied = tmp_path / 'replied'

    async def slow_model(self, payload):
        await asyncio.sleep(0.5)  # the container exits meanwhile
        replied.write_text('1')
        return {'ok': True}

    monkeypatch.setattr(Broker, 'handle', slow_model)
    return _fake_docker(tmp_path, f'if [ "$1" = run ]; then IFS= read -r line; cat {tmp_path / "frames"}; fi\nexit 0\n'), replied


def test_a_container_that_exits_during_a_model_call_reports_its_timeout_not_docker(tmp_path, monkeypatch):
    docker, replied = _container_gone_during_model_call(tmp_path, monkeypatch, {'status': 'timeout', 'steps': 48})
    cfg = Config('http://127.0.0.1:4599/', 'scripted', docker=docker)
    request = DiscoveryRequest(schemaVersion='discovery.v1', runId='r1', targetUrl=cfg.fixture_url)
    response, stats = asyncio.run(discover(request, cfg))
    assert replied.exists()  # the reply really went to a closed pipe
    assert response.status == 'PARTIAL' and response.reason == 'timeout' and stats['reason'] == 'timeout', stats
    assert stats['cleanup'] == 'ok'


def test_a_container_that_exits_during_a_model_call_without_a_result_is_no_result(tmp_path, monkeypatch):
    docker, replied = _container_gone_during_model_call(tmp_path, monkeypatch, None)
    cfg = Config('http://127.0.0.1:4599/', 'scripted', docker=docker)
    request = DiscoveryRequest(schemaVersion='discovery.v1', runId='r1', targetUrl=cfg.fixture_url)
    response, stats = asyncio.run(discover(request, cfg))
    assert replied.exists()
    assert response.status == 'FAILED' and stats['reason'] == 'no_result', stats


def test_a_recovery_container_that_exits_during_a_model_call_reports_its_timeout(tmp_path, monkeypatch):
    from discovery_service.launcher import recover

    docker, replied = _container_gone_during_model_call(tmp_path, monkeypatch, {'status': 'timeout', 'steps': 3})
    cfg = Config('http://127.0.0.1:4599/', 'scripted', docker=docker)
    response, stats = asyncio.run(recover(_recovery_request(), cfg))
    assert replied.exists()
    assert response.status == 'PARTIAL' and response.reason == 'timeout' and stats['reason'] == 'timeout', stats


def test_discovery_statistics_say_why_the_agents_candidates_were_dropped(tmp_path):
    idea = {'title': 'Open the cart', 'goal': 'A shopper opens the cart from the header.', 'rationale': 'Cart link seen.',
            'relevant_paths': ['/cart.html'], 'expected_behavior': ['The cart page opens']}
    outcome = {'status': 'completed', 'success': True, 'steps': 3, 'output': {'candidates': [
        {**idea, 'relevant_paths': ['/never-opened.html']},
        {**idea, 'title': 'Log in', 'goal': 'Log in with password: Test@1234 on the cart page.'},
    ]}}
    cfg = Config('http://127.0.0.1:4599/', 'scripted', docker=_fake_container(tmp_path, outcome))
    request = DiscoveryRequest(schemaVersion='discovery.v1', runId='r1', targetUrl=cfg.fixture_url)
    response, stats = asyncio.run(discover(request, cfg))
    assert response.reason == 'no_valid_candidates', stats
    assert response.statistics is not None
    assert response.statistics.agentCandidates == 2
    assert response.statistics.droppedByReason == {'path_not_observed': 1, 'unsafe_text': 1}
    assert stats['droppedByReason'] == {'path_not_observed': 1, 'unsafe_text': 1}

    timed_out = Config('http://127.0.0.1:4599/', 'scripted', docker=_fake_container(tmp_path, {'status': 'timeout', 'steps': 9}))
    response, _ = asyncio.run(discover(request, timed_out))
    assert response.statistics is not None and response.statistics.droppedByReason is None


def _found(*controls):
    return {'status': 'completed', 'success': True, 'steps': 4, 'output': {
        'outcome': 'found', 'reached': 'The order summary', 'reason': None, 'note': None,
        'steps': [{'action': 'click', 'control': c, 'valueKey': None, 'option': None, 'path': '/cart.html'} for c in controls],
    }}


def test_recover_returns_a_found_route(tmp_path):
    from discovery_service.launcher import recover

    cfg = Config('http://127.0.0.1:4599/', 'scripted', docker=_fake_container(tmp_path, _found("button 'Apply'")))
    response, stats = asyncio.run(recover(_recovery_request(), cfg))
    assert response.status == 'COMPLETED' and response.reason == 'ok', stats
    assert response.route is not None and response.route.outcome == 'found'
    assert [s.control for s in response.route.steps] == ["button 'Apply'"]
    assert response.statistics is not None and stats['cleanup'] == 'ok'


def test_recovery_filters_session_and_url_from_model_requests_and_returned_routes():
    from discovery_service.launcher import recovery_redactions, recovery_target, to_recovery_response

    request = _recovery_request(startUrl='http://127.0.0.1:4599/cart.html?nonce=query-token-123', session={
        'cookies': [{'name': 'sid', 'value': 'http-only-token-123', 'domain': '127.0.0.1', 'path': '/',
                     'expires': -1, 'secure': False, 'httpOnly': True, 'sameSite': 'Lax'}],
        'origins': [{'origin': 'http://127.0.0.1:4599', 'localStorage': [
            {'name': 'cart', 'value': '{"token":"nested-storage-token-123"}'},
        ]}],
    })
    target = recovery_target(Config('http://127.0.0.1:4599/', 'scripted'), request.startUrl, False)
    sensitive = [request.startUrl, 'query-token-123', 'http-only-token-123', 'nested-storage-token-123']
    redact = recovery_redactions(request, target)
    outbound = redact({'messages': [{'content': ' '.join(sensitive)}]})
    response, _ = to_recovery_response(request, _found('button ' + ' '.join(sensitive)), target)
    assert response.route is not None
    assert all(secret not in json.dumps(outbound) and secret not in response.line() for secret in sensitive)


def test_recovery_fill_keys_cannot_replace_session_masks_in_model_requests():
    from discovery_service.launcher import recovery_redactions, recovery_target

    cookie = 'a-session-token-123'
    fills = [
        {'key': 'recovery-private-0', 'field': 'Promo code', 'value': 'spring-offer-234'},
        {'key': 'recovery-private-0_', 'field': 'Delivery note', 'value': 'front-desk-345'},
        {'key': 'recovery-private-1', 'field': 'Pickup code', 'value': 'pickup-code-456'},
    ]
    request = _recovery_request(
        session={'cookies': [{'name': 'sid', 'value': cookie, 'domain': '127.0.0.1', 'path': '/',
                             'expires': -1, 'secure': False, 'httpOnly': True, 'sameSite': 'Lax'}], 'origins': []},
        values=fills,
    )
    target = recovery_target(Config('http://127.0.0.1:4599/', 'scripted'), request.startUrl, False)
    redact = recovery_redactions(request, target, include_values=True)
    messages = [{'content': cookie}, {'content': request.startUrl}, *[{'content': v['value']} for v in fills]]
    outbound = redact({'messages': messages})['messages']

    assert cookie not in outbound[0]['content']
    assert request.startUrl not in outbound[1]['content']
    fill_masks = [f"<secret:{v['key']}>" for v in fills]
    assert all(message['content'] not in fill_masks for message in outbound[:2])
    assert [message['content'] for message in outbound[2:]] == fill_masks


def test_recover_discards_route_matching_destructive_remaining_step(tmp_path):
    from discovery_service.launcher import recover

    for control in ("button 'Place order'", 'Button "PLACE  ORDER"', 'Place order button'):
        cfg = Config('http://127.0.0.1:4599/', 'scripted',
                     docker=_fake_container(tmp_path, _found("button 'Apply'", control)))
        response, _ = asyncio.run(recover(_recovery_request(), cfg))
        assert response.status == 'COMPLETED', control
        assert response.route is not None
        assert (response.route.outcome, response.route.reason, response.route.steps) == ('not_found', 'destructive_needed', []), control


def test_recovery_does_not_forward_an_unrecognized_value_key():
    from discovery_service.launcher import recovery_target, to_recovery_response

    request = _recovery_request()
    target = recovery_target(Config('http://127.0.0.1:4599/', 'scripted'), request.startUrl, False)
    outcome = _found("textbox 'Promo'")
    step = outcome['output']['steps'][0]
    step.update(action='fill', valueKey='some-value-the-scout-saw')
    response, _ = to_recovery_response(request, outcome, target)
    assert response.status == 'PARTIAL' and response.route is None


def test_recover_blocks_a_start_url_off_the_fixture_origin():
    from discovery_service.launcher import recover

    cfg = Config('http://127.0.0.1:4599/', 'scripted', docker='/nonexistent/docker')
    for url in ('http://127.0.0.1:4600/cart.html', 'http://example.com/cart.html'):
        response, stats = asyncio.run(recover(_recovery_request(startUrl=url), cfg))
        assert response.status == 'BLOCKED' and response.reason == 'target_not_allowed' and stats['reason'] == 'target_not_allowed'
    live = _recovery_request(startUrl='https://shop.example/checkout?step=2', live=True)
    response, _ = asyncio.run(recover(live, cfg))  # live sites are off in this config
    assert response.status == 'BLOCKED'


@pytest.mark.parametrize('case', json.loads((Path(__file__).parent / 'recovery_pages.json').read_text()), ids=lambda c: c['page'][:60])
def test_recovery_target_agrees_with_the_worker_on_the_stuck_page(case):
    """packages/testing-engine's isScoutablePage is tested with the same table, so the two rule sets cannot drift apart."""
    from discovery_service.launcher import recovery_target
    from discovery_service.policy import PolicyError

    cfg = Config('http://127.0.0.1:4599/', 'scripted', live_sites=True)
    try:
        recovery_target(cfg, case['page'], case['target'].startswith('https://'))
        accepted = True
    except PolicyError:
        accepted = False
    assert accepted is case['accepted']


def test_browser_use_private_cdp_api_exists():
    """Session injection depends on Browser Use 1.0.6's private Browser._cdp(): fail loudly if it disappears."""
    import functools
    import inspect

    from browser_use import Browser
    from browser_use.browser import browser as browser_module

    assert callable(getattr(Browser, '_cdp', None)), 'browser_use.Browser._cdp is gone: session injection needs it'
    params = inspect.signature(browser_module._daemon_cdp).parameters
    assert list(params)[:3] == ['name', 'method', 'session_id']
    cdp = Browser('chromium', headless=True)._cdp()
    assert isinstance(cdp, functools.partial) and cdp.func is browser_module._daemon_cdp


class _FakeCdp:
    def __init__(self, origin: str = 'http://127.0.0.1:4599', not_ready: int = 2) -> None:
        self.calls: list[tuple[str, dict]] = []
        self.origin, self.not_ready, self.url = origin, not_ready, 'about:blank'

    def __call__(self, method, session_id=None, **params):
        self.calls.append((method, params))
        if method == 'Page.navigate':
            self.url, self.polls = params['url'], 0
            return {'frameId': 'f'}
        if method == 'Runtime.evaluate' and 'readyState' in params['expression']:
            self.polls += 1
            state = 'loading' if self.polls <= self.not_ready else 'complete'
            return {'result': {'value': f'{self.origin} {state}'}}
        return {'result': {}}


def test_session_injection_stays_on_the_target_host():
    import pytest

    from discovery_service.runner import InjectionError, inject_session

    session = {
        'cookies': [
            {'name': 'sid', 'value': 'abc', 'domain': '127.0.0.1', 'path': '/', 'expires': -1, 'httpOnly': True,
             'secure': False, 'sameSite': 'Lax'},
            {'name': 'kept', 'value': '1', 'domain': '127.0.0.1', 'path': '/', 'expires': 2000000000.0, 'httpOnly': False,
             'secure': False, 'sameSite': 'Strict'},
            {'name': 'off', 'value': 'x', 'domain': 'other.example', 'path': '/', 'expires': -1, 'httpOnly': False,
             'secure': False, 'sameSite': 'Lax'},
        ],
        'origins': [{'origin': 'http://127.0.0.1:4599', 'localStorage': [{'name': 'k"1', 'value': "v'</script>"}]},
                    {'origin': 'http://127.0.0.1:4600', 'localStorage': [{'name': 'no', 'value': 'no'}]}],
    }
    cdp = _FakeCdp()
    counts = inject_session(cdp, session, 'http://127.0.0.1:4599', 'http://127.0.0.1:4599/cart.html?step=1')
    assert counts == {'cookies': 2, 'items': 1}
    cookies = next(p['cookies'] for m, p in cdp.calls if m == 'Storage.setCookies')
    assert [c['name'] for c in cookies] == ['sid', 'kept']
    assert 'expires' not in cookies[0] and cookies[1]['expires'] == 2000000000.0
    assert cookies[0]['httpOnly'] is True and cookies[0]['sameSite'] == 'Lax'
    navigations = [p['url'] for m, p in cdp.calls if m == 'Page.navigate']
    assert navigations == ['http://127.0.0.1:4599/robots.txt', 'http://127.0.0.1:4599/cart.html?step=1']
    sets = [p['expression'] for m, p in cdp.calls if m == 'Runtime.evaluate' and 'setItem' in p['expression']]
    assert sets == [f'if (location.origin !== {json.dumps(cdp.origin)}) throw new Error(\'origin changed\');localStorage.setItem({json.dumps(chr(107) + chr(34) + "1")},{json.dumps(chr(118) + chr(39) + "</script>")})']
    # the storage was written only after the same-origin document had loaded (polled, not slept)
    first_set = next(i for i, (m, p) in enumerate(cdp.calls) if 'setItem' in p.get('expression', ''))
    assert [p['expression'] for m, p in cdp.calls[:first_set] if m == 'Runtime.evaluate'][-1].count('readyState')
    with pytest.raises(InjectionError):
        inject_session(_FakeCdp(), session, 'http://127.0.0.1:4599', 'http://evil.example/cart.html')
    with pytest.raises(InjectionError):  # the page answered from another origin (a redirect off the host)
        inject_session(_FakeCdp(origin='http://evil.example'), {'cookies': [], 'origins': []},
                       'http://127.0.0.1:4599', 'http://127.0.0.1:4599/cart.html', timeout_s=0.5)


def test_recovery_task_redacts_values_mentioned_in_the_step_text():
    from discovery_service.runner import recovery_agent_inputs

    start = {
        'goal': 'A shopper applies the code TEA10-SECRET and orders 42 teas, not 2042.',
        'done': ["Fill 'Promo code' with 'TEA10-SECRET'", 'Set quantity to 42'],
        'failed': {'description': "Click 'Apply' after typing TEA10-SECRET", 'error': 'Field showed TEA10-SECRET'},
        'remaining': [{'description': 'See TEA10-SECRET accepted', 'destructive': False}],
        'values': [{'key': 'promo', 'field': 'Promo code', 'value': 'TEA10-SECRET'},
                   {'key': 'qty', 'field': 'Quantity', 'value': '42'}],
    }
    start_url = 'http://127.0.0.1:4599/cart.html?code=TEA10-SECRET'
    task, sensitive = recovery_agent_inputs(start, 'http://127.0.0.1:4599', start_url, live=False)
    assert 'TEA10-SECRET' not in task
    assert task.count('<secret:promo>') == 5  # goal, done, failed (x2), remaining
    # A value under 4 characters is replaced only where it stands alone, as Browser Use redacts it.
    assert 'orders <secret:qty> teas, not 2042' in task and 'Set quantity to <secret:qty>' in task
    assert "type_secret('promo')" in task and "type_secret('qty')" in task
    assert sensitive == {'http://127.0.0.1:4599': {'promo': 'TEA10-SECRET', 'qty': '42'}}
