"""The scripted model on a recovery task: it acts on the stuck page, then reports the route its own cell observed."""

from __future__ import annotations

import json
from types import SimpleNamespace

from pydantic_ai.messages import ModelRequest, ToolReturnPart, UserPromptPart

from discovery_service.runner import build_recovery_task
from discovery_service.scripted_model import ScriptedModel, recovery_facts

TASK = build_recovery_task(
    'http://shop.test:4719/checkout?step=contact', 'Delivery options are shown', ['Open the checkout'],
    {'description': "Click the 'Continue to delivery' button", 'error': 'No element matched'},
    [{'description': 'Read the options', 'destructive': False}, {'description': "Click the 'Place order' button", 'destructive': True}],
    ['contactName'], live=False, fields={'contactName': "Fill the 'Contact name' field"},
)
ROUTE = {'outcome': 'found', 'reached': 'Delivery', 'steps': [{'action': 'click', 'control': "button 'Next'", 'path': '/checkout'}]}
INFO = SimpleNamespace(output_tools=[SimpleNamespace(name='finish')])


def respond(*returns: str):
    model = ScriptedModel()
    messages = [ModelRequest(parts=[UserPromptPart(content=TASK)]),
                *[ModelRequest(parts=[ToolReturnPart('python', text, 'call')]) for text in returns]]
    return model._respond(messages, INFO).parts[0]


def test_reads_the_failed_step_the_forbidden_steps_and_the_value_names_from_the_task():
    assert recovery_facts(TASK) == {
        'failed': "Click the 'Continue to delivery' button",
        'never': ["Click the 'Place order' button"],
        'fields': {'contactName': "Fill the 'Contact name' field"},
    }


def test_explores_the_stuck_page_then_reports_what_the_cell_found():
    cell = respond()
    assert cell.tool_name == 'python' and 'Continue to delivery' in cell.args['code']
    done = respond('ROUTE ' + json.dumps(ROUTE))
    assert done.tool_name == 'finish' and done.args == {'result': ROUTE, 'success': True}


def test_a_failed_cell_is_no_route_never_a_made_up_one():
    done = respond('Traceback: boom')
    assert done.args['result'] == {'outcome': 'not_found', 'steps': [], 'reason': 'agent_error'}
