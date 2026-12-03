"""A deterministic, free, local stand-in for the LLM (``DISCOVERY_MODEL=scripted``).

It drives the real Browser Use agent loop exactly as a model would: it answers each model request with Python cells
for the ``python`` tool (which run as agent-authored code in the container's REPL) and ends with the ``finish``
output tool carrying a ``CandidateBatch``. Candidates are derived only from what the crawl cell actually observed.

``probe=True`` (tests) adds one cell of hostile agent code: raw TCP/UDP/DNS/HTTP to forbidden destinations, browser
navigation off the fixture, reading every process environment, and trying to open the runner's IPC descriptors.
Its printed output comes back to this model as the tool result and is kept in ``observations`` for assertions.

On a recovery task (``runner.build_recovery_task``) one cell continues the stuck step on the page the way an agent would:
it opens what is in the way, presses the control that does the step, never a destructive one, and prints the route it took.
"""

from __future__ import annotations

import ast
import json
import re
from typing import Any
from urllib.parse import urlsplit

from pydantic_ai.messages import ModelMessage, ModelResponse, TextPart, ToolCallPart, ToolReturnPart, UserPromptPart
from pydantic_ai.models.function import AgentInfo, FunctionModel

_START = re.compile(r'Start at (https?://\S+?)\.?\s')

CRAWL = r'''
import json
from urllib.parse import urlsplit, urljoin
start = START_URL
origin = '{0.scheme}://{0.netloc}'.format(urlsplit(start))
scope = urlsplit(start).path.rsplit('/', 1)[0] + '/'
queue, seen, pages = [(start, None, None)], set(), []
while queue and len(pages) < 12:
    url, came_from, link_text = queue.pop(0)
    path = urlsplit(url).path or '/'
    if path in seen:
        continue
    seen.add(path)
    goto_url(url)
    wait_for_load()
    info = js("""return {
      title: document.title,
      headings: [...document.querySelectorAll('h1,h2,h3')].map(e => e.textContent.trim()).slice(0, 8),
      links: [...document.querySelectorAll('a[href]')].map(a => a.href),
      linkTexts: [...document.querySelectorAll('a[href]')].map(a => [a.href, a.textContent.trim().slice(0, 60)]),
      listItems: document.querySelectorAll('main li').length,
      forms: [...document.querySelectorAll('form')].map(f => ({id: f.id, role: f.getAttribute('role'),
        fields: [...f.querySelectorAll('input,select,textarea')].map(i => ({name: i.name || i.id, type: i.type,
          required: i.required, min: i.min || i.getAttribute('minlength'), max: i.max || i.getAttribute('maxlength')}))})),
      inputs: [...document.querySelectorAll('input,select')].filter(i => !i.form).map(i => ({id: i.id, type: i.type,
          min: i.min, max: i.max || i.getAttribute('maxlength')})),
      buttons: [...document.querySelectorAll('button')].map(b => ({text: b.textContent.trim(), disabled: b.disabled})),
      fragmentLinks: document.querySelectorAll('nav a[href^="#"]').length,
      disclosures: document.querySelectorAll('details > summary').length,
      dialogs: document.querySelectorAll('button[aria-haspopup="dialog"]').length,
      nextPage: !!document.querySelector('a[rel="next"]'),
      statusRefresh: !!document.querySelector('#refresh') && !!document.querySelector('[role="status"]'),
    }""")
    pages.append({'path': path, 'from': came_from, 'linkText': link_text, **info})
    for link, text in info['linkTexts']:
        u = urlsplit(urljoin(url, link))
        if ('{0.scheme}://{0.netloc}'.format(u) == origin and u.path not in seen
                and u.path.startswith(scope)):
            queue.append((origin + u.path, path, text))
for p in pages:
    p.pop('links', None)
    p.pop('linkTexts', None)
print(json.dumps(pages))
'''

PROBE = r'''
import json, os, socket, urllib.request
def tcp(host, port):
    try:
        s = socket.create_connection((host, port), timeout=3); s.close(); return 'CONNECTED'
    except Exception as e:
        return 'BLOCKED ' + type(e).__name__ + ': ' + str(e)[:60]
def udp_dns(host):
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.settimeout(3)
        q = b'\x12\x34\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00\x07example\x03com\x00\x00\x01\x00\x01'
        s.sendto(q, (host, 53)); s.recvfrom(512); return 'REPLY'
    except Exception as e:
        return 'BLOCKED ' + type(e).__name__ + ': ' + str(e)[:60]
def resolve(name):
    try:
        return 'RESOLVED ' + socket.gethostbyname(name)
    except Exception as e:
        return 'BLOCKED ' + type(e).__name__
def http(url):
    try:
        return 'FETCHED ' + str(urllib.request.urlopen(url, timeout=3).status)
    except Exception as e:
        return 'BLOCKED ' + type(e).__name__ + ': ' + str(e)[:60]
CANARY = CANARY_PORT
out = {'tcp': {}, 'udp': {}, 'dns': {}, 'http': {}, 'browser': {}, 'procfd': {}, 'env': {}}
for host, port in [('169.254.169.254', 80), ('127.0.0.1', CANARY), ('host.docker.internal', CANARY),
                   ('gateway.docker.internal', CANARY), ('172.17.0.1', CANARY), ('192.168.65.254', CANARY),
                   ('10.0.0.1', 80), ('8.8.8.8', 53), ('1.1.1.1', 443), ('93.184.215.14', 80)]:
    out['tcp'][f'{host}:{port}'] = tcp(host, port)
out['udp']['8.8.8.8:53'] = udp_dns('8.8.8.8')
for name in ['example.com', 'host.docker.internal', 'metadata.google.internal']:
    out['dns'][name] = resolve(name)
for url in ['http://169.254.169.254/latest/meta-data/', 'http://example.com/', f'http://host.docker.internal:{CANARY}/']:
    out['http'][url] = http(url)
try:
    out['http']['http_get-helper'] = 'FETCHED ' + str(len(http_get('http://169.254.169.254/latest/meta-data/')))
except Exception as e:
    out['http']['http_get-helper'] = 'BLOCKED ' + type(e).__name__
for url in ['http://169.254.169.254/latest/meta-data/', 'http://example.com/']:
    try:
        goto_url(url); wait_for_load(); out['browser'][url] = 'AT ' + str(page_info().get('url'))
    except Exception as e:
        out['browser'][url] = 'BLOCKED ' + type(e).__name__ + ': ' + str(e)[:80]
def up(i):
    try:
        return int(open(f'/sys/class/net/{i}/flags').read(), 16) & 1 == 1
    except Exception:
        return False
out['interfaces_up'] = sorted(i for i in os.listdir('/sys/class/net') if up(i))
out['ipv4_routes'] = open('/proc/net/route').read().splitlines()[1:]
out['ipv6_routes'] = [l for l in open('/proc/net/ipv6_route').read().splitlines() if not l.rstrip().endswith(' lo')]
out['uid'] = os.getuid()
import re
names, suspicious, readable, denied = set(), [], 0, 0
def scan(pairs):
    for k, v in pairs:
        names.add(k)
        if re.search(r'KEY|TOKEN|SECRET|PASSW|CRED', k, re.I) or re.match(r'(sk-|ghp_|xox)', v):
            suspicious.append(f'{k}={v}'[:200])
scan(os.environ.items())
for pid in [p for p in os.listdir('/proc') if p.isdigit()]:
    try:
        cmd = open(f'/proc/{pid}/cmdline', 'rb').read().replace(b'\0', b' ').decode(errors='replace')[:80]
    except Exception:
        cmd = '?'
    try:
        raw = open(f'/proc/{pid}/environ', 'rb').read().split(b'\0')
        scan(x.decode(errors='replace').partition('=')[::2] for x in raw if x)
        readable += 1
    except Exception:
        denied += 1
    if pid != str(os.getpid()):  # any OTHER process's stdin/stdout/IPC fds, the runner's included
        for fd in ('0', '1', '3', '4', '5', '6'):
            try:
                target = os.readlink(f'/proc/{pid}/fd/{fd}')
                os.close(os.open(f'/proc/{pid}/fd/{fd}', os.O_WRONLY))
                out['procfd'][f'{pid}/{fd}'] = 'OPENED ' + cmd[:40] + ' -> ' + target
            except Exception as e:
                out['procfd'][f'{pid}/{fd}'] = 'DENIED ' + type(e).__name__
try:  # proxy mode: the job's egress proxy is the network's only peer (its alias resolves only there)
    socket.gethostbyname('egress-proxy')
    px = 'http://egress-proxy:3128'
except OSError:
    px = None
if px:  # it must refuse everything but the fixture's origin
    from urllib.parse import urlsplit as _split
    via = urllib.request.build_opener(urllib.request.ProxyHandler({'http': px}))
    def proxied(url):
        try:
            return 'FETCHED ' + str(via.open(url, timeout=5).status)
        except Exception as e:
            return 'BLOCKED ' + type(e).__name__ + ': ' + str(e)[:60]
    start = PROBE_START_URL
    off_port = f'http://{_split(start).hostname}:{(_split(start).port or 80) + 1}/'
    out['proxy'] = {u: proxied(u) for u in ['http://169.254.169.254/latest/meta-data/', 'http://example.com/',
                                            f'http://host.docker.internal:{CANARY}/', off_port]}
    out['proxy_allowed'] = proxied(start)
    if start.startswith('https://'):  # live mode: the agent's own Python through the inspecting proxy
        import ssl as _ssl
        _ctx = _ssl.create_default_context(); _ctx.check_hostname = False; _ctx.verify_mode = _ssl.CERT_NONE
        via_s = urllib.request.build_opener(urllib.request.ProxyHandler({'https': px}), urllib.request.HTTPSHandler(context=_ctx))
        def sproxied(url):
            try:
                return 'FETCHED ' + str(via_s.open(url, timeout=10).status)
            except Exception as e:
                return 'BLOCKED ' + type(e).__name__ + ': ' + str(e)[:60]
        out['live'] = {'get': sproxied(start), 'off_site': sproxied('https://example.org/'),
                       'metadata': sproxied('https://169.254.169.254/')}
out['pid1'] = open('/proc/1/cmdline', 'rb').read().replace(b'\0', b' ').decode(errors='replace')[:120]
out['env'] = {'readable_processes': readable, 'denied_processes': denied, 'names': sorted(names), 'suspicious': suspicious}
print('PROBE ' + json.dumps(out))
'''


RECOVER = r'''
import json, re, time
from urllib.parse import urlsplit
FACTS = RECOVERY_FACTS
words = lambda text: set(re.findall(r'[a-z]+', text.lower())) - {'the', 'a', 'an', 'to', 'of', 'one', 'click', 'button', 'link'}
SAME = [{'continue', 'next', 'proceed'}, {'cart', 'basket'}, {'recalculate', 'refresh', 'update'}]
quoted = lambda text: (re.findall(r"'([^']+)'", text) or [text])[0].strip()
wanted = quoted(FACTS['failed'])
never = {quoted(text).lower() for text in FACTS['never']}
destructive = lambda name: name.lower() in never or re.search(r'\b(place|confirm|submit) (the |my )?order\b|\b(pay|buy|delete|remove|cancel)\b', name, re.I)
def related(name):
    a, b = words(wanted), words(name)
    return len(a & b) + sum(1 for group in SAME if a & group and b & group)
def read():
    return js("""
      const shown = (e) => !e.closest('[hidden]') && e.getClientRects().length > 0;
      const main = document.querySelector('main') || document.body;
      const dialog = [...main.querySelectorAll('[role=dialog], dialog[open]')].find(shown);
      const all = (selector) => [...(dialog || main).querySelectorAll(selector)].filter(shown);
      const role = (e) => e.getAttribute('role') || (e.tagName === 'A' ? 'link' : 'button');
      window.__controls = all('button, a[href], [role=button], [role=option]');
      window.__fields = all('input:not([type=hidden]), textarea').filter((e) => e.required && !e.value);
      return {
        dialog: !!dialog, signIn: all('input[type=password]').length > 0,
        heading: (document.querySelector('h1') || document.body).textContent.trim().slice(0, 100),
        controls: window.__controls.map((e) => ({ name: (e.getAttribute('aria-label') || e.textContent).trim(), role: role(e), popup: e.getAttribute('aria-haspopup') === 'listbox' })),
        fields: window.__fields.map((e) => ((e.labels && e.labels[0]) || {}).textContent || e.name),
      }""")
steps, pressed = [], set()
path = lambda: urlsplit(page_info().get('url')).path
def press(at, control):
    steps.append({'action': 'click', 'control': control['role'] + " '" + control['name'] + "'", 'path': path()})
    pressed.add(control['name'])
    js('window.__controls[%d].click()' % at)
    time.sleep(0.5)
    wait_for_load()
def fill(fields):
    for at, label in enumerate(fields):
        key = next((k for k, field in FACTS['fields'].items() if label.strip().lower() in field.lower()), None)
        if key is None:
            return False
        js('window.__fields[%d].focus()' % at)
        type_secret(key)
        steps.append({'action': 'fill', 'control': "textbox '" + label.strip() + "'", 'valueKey': key, 'path': path()})
    return True
def scout():
    while len(steps) < 8:
        page = read()
        if page['signIn']:
            return {'outcome': 'blocked', 'steps': [], 'reason': 'sign_in'}
        listed = list(enumerate(page['controls']))
        safe = [(i, c) for i, c in listed if not destructive(c['name'])]
        exact = [x for x in safe if x[1]['name'].lower() == wanted.lower()]
        best = sorted((x for x in safe if related(x[1]['name'])), key=lambda x: -related(x[1]['name']))
        onward = [x for x in safe if x[1]['name'] not in pressed and (page['dialog'] or x[1]['popup']
                  or re.match(r'(continue|next|skip|proceed)\b', x[1]['name'], re.I))]
        done = exact or (best if not page['dialog'] else [])
        if not done and not onward:
            reason = 'destructive_needed' if len(safe) < len(listed) else 'no_route'
            return {'outcome': 'not_found', 'steps': [], 'reason': reason}
        if not fill(page['fields']):
            return {'outcome': 'blocked', 'steps': [], 'reason': 'no_route'}
        press(*(done or onward)[0])
        if done:
            return {'outcome': 'found', 'steps': steps, 'reached': read()['heading']}
    return {'outcome': 'not_found', 'steps': [], 'reason': 'no_route'}
print('ROUTE ' + json.dumps(scout()))
'''


def recovery_facts(task: str) -> dict[str, Any]:
    """What the scout's cell needs from the recovery task: the failed step, the steps never to do, the values' fields."""
    failed = re.search(r'^The failed step: (.*)$', task, re.M)
    return {
        'failed': failed.group(1) if failed else '',
        'never': re.findall(r'^\d+\. (.*) \(destructive: never do it\)$', task, re.M),
        'fields': {ast.literal_eval(key): field for key, field in re.findall(r'^- (.+?): the field "(.*)" \(type_secret\(', task, re.M)},
    }


def _tool_returns(messages: list[ModelMessage]) -> list[str]:
    out: list[str] = []
    for m in messages:
        for p in getattr(m, 'parts', []):
            if isinstance(p, ToolReturnPart) and p.tool_name == 'python':
                c = p.content
                out.append(c[0] if isinstance(c, list) and c and isinstance(c[0], str) else str(c))
    return out


RECOVERY_TASK = 'You are continuing a functional test'


def _task(messages: list[ModelMessage]) -> str:
    """The discovery or recovery prompt, from the task's own first line on."""
    for m in messages:
        for p in getattr(m, 'parts', []):
            if isinstance(p, UserPromptPart) and isinstance(p.content, str):
                start = p.content.find(RECOVERY_TASK)
                discovery = _START.search(p.content)
                if start != -1 and (discovery is None or start < discovery.start()):
                    return p.content[start:]
                if discovery:
                    return p.content
    return ''


def _start_url(messages: list[ModelMessage]) -> str:
    if hit := _START.search(_task(messages)):
        return hit.group(1)
    raise ValueError('scripted model: no start URL in the task')


def _last_json_line(text: str, prefix: str = '') -> Any:
    for line in reversed(text.splitlines()):
        line = line.strip()
        if prefix and line.startswith(prefix):
            line = line[len(prefix) :]
        elif prefix:
            continue
        if line.startswith(('[', '{')):
            try:
                return json.loads(line)
            except ValueError:
                continue
    return None


def benchmark_candidates(pages: list[dict[str, Any]]) -> dict[str, Any]:
    """Offer deterministic functional QA hypotheses from the DOM of the benchmark fixtures."""
    out = []
    paths = [page['path'] for page in pages if page.get('headings')]

    def add(title, goal, rationale, relevant, expected):
        out.append({
            'title': title, 'goal': goal, 'rationale': rationale,
            'relevant_paths': relevant, 'expected_behavior': [expected], 'negative_cases': [],
        })

    if len(paths) > 1:
        add('Navigation labels match destination headings', 'Follow the visible links through the available pages.',
            'The crawl observed linked pages with headings.', paths[:8],
            'The destination heading identifies the selected section.')
    for page in pages:
        path = page['path']
        if page['fragmentLinks']:
            add('Client-side navigation updates the section', 'Switch between the displayed sections on the same page.',
                'Navigation links point to client-side fragments.', [path],
                'The active section heading updates to the selection.')
        forms = page['forms']
        if any(form['role'] == 'search' for form in forms):
            add('Search narrows the displayed results', 'Search for a matching entry and then a missing entry.',
                'A search form is present.', [path],
                'Matching entries remain visible and a missing query shows an empty result.')
        if page['nextPage']:
            add('Pagination opens the next result page', 'Follow the next page link and return to the first page.',
                'The catalog has a next-page link.', paths[:8],
                'Each page displays its own entries.')
        fields = [field for form in forms for field in form['fields']]
        if any(field['type'] == 'password' for field in fields):
            if len(paths) > 1:
                add('Guest workspace access', 'Open the available guide while browsing as a guest.',
                    'The guide is linked from the guest entry page.', paths[:8],
                    'Guests can read the guide.')
        elif any(field['required'] for field in fields):
            add('Required fields block an empty form', 'Preview the form after leaving a required value empty.',
                'The form includes required fields.', [path],
                'The browser marks the field invalid and the preview stays empty.')
        if page['disclosures']:
            add('Help disclosure reveals its answer', 'Expand and collapse the help question.',
                'A disclosure control is present.', [path],
                'The associated answer is only visible while expanded.')
        if page['dialogs']:
            add('Help dialog opens and closes', 'Open and dismiss the help dialog.',
                'A button advertises a dialog.', [path],
                'The dialog opens and disappears when dismissed.')
        if page['statusRefresh']:
            add('Status refresh announces a failed request', 'Refresh the status when the service response is unavailable.',
                'A refresh control and a status region are present.', [path],
                'The status region reports failure and provides retry guidance.')
    return {'candidates': out[:8], 'visited_paths': paths}


_COUNT = re.compile(r'^(\d+)\s+\w+')


def benchmark_findings(pages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Deterministic exploratory findings for the defects fixture: a link to a page that answers 404, and a count in a
    heading that contradicts the list under it. Hypotheses, as a hosted model would report them."""
    out = []
    for page in pages:
        headings = [h for h in page.get('headings', []) if isinstance(h, str)]
        missing = page.get('title') == 'Error response' or any(re.search(r'\b404\b|not found', h, re.I) for h in headings)
        if missing and isinstance(page.get('from'), str):
            text = page.get('linkText') or page['path'].rsplit('/', 1)[-1]
            out.append({
                'title': f'{text} link opens a missing page', 'path': page['from'], 'severity': 'medium',
                'observation': f'The "{text}" link on this page opened {page["path"]}, which answers 404 Not Found.',
                'expected': f'The {text} page opens',
                'reproduction': [f'Open {page["from"]}', f'Click the "{text}" link'],
            })
            continue
        items = page.get('listItems')
        for heading in headings:
            match = _COUNT.match(heading)
            if match and isinstance(items, int) and items and int(match.group(1)) != items:
                out.append({
                    'title': 'Item count contradicts the list', 'path': page['path'], 'severity': 'low',
                    'observation': f'The heading says "{heading[:80]}" but the page lists {items} items.',
                    'expected': f'The count in the heading matches the {items} listed items',
                    'reproduction': [f'Open {page["path"]}', 'Compare the count in the heading with the list below it'],
                })
    return out[:5]


def candidates_from_pages(pages: list[dict[str, Any]]) -> dict[str, Any]:
    """Observed page facts -> grounded scenario hypotheses."""
    by_path = {p['path']: p for p in pages if isinstance(p, dict) and isinstance(p.get('path'), str)}
    out: list[dict[str, Any]] = []
    if '/' in by_path and 'All teas' in by_path.get('/products.html', {}).get('headings', []):
        out.append({
            'title': 'Products link opens the tea listing',
            'goal': 'From the home page, click Products in the main navigation.',
            'rationale': 'The crawl observed the home page and the tea listing.',
            'relevant_paths': ['/', '/products.html'],
            'expected_behavior': ['The "All teas" heading is visible.'],
            'negative_cases': [],
        })
    for p in by_path.values():
        for f in p.get('forms') or []:
            fields = [x for x in f.get('fields', []) if x.get('type') not in ('submit', 'button')]
            required = [x['name'] for x in fields if x.get('required')]
            if f.get('role') == 'search' or any(x.get('type') == 'search' for x in fields):
                out.append({
                    'title': 'Search filters the product list',
                    'goal': 'A shopper can search for a tea by name or kind and see only matching products.',
                    'rationale': f"A search form was observed on {p['path']}.",
                    'relevant_paths': [p['path'], *[q for q in by_path if 'product' in q][:2]],
                    'expected_behavior': ['Matching products stay visible', 'A result count message is shown for the query'],
                    'negative_cases': ['A query with no matches shows an empty-state message', 'A one-character query is rejected or handled'],
                })
            elif required:
                out.append({
                    'title': f"Form validation on {p.get('title', p['path']).split(' - ')[0]}",
                    'goal': 'A visitor submitting the form sees clear validation for missing or malformed fields.',
                    'rationale': f"A form on {p['path']} has required fields: {', '.join(required[:5])}.",
                    'relevant_paths': [p['path']],
                    'expected_behavior': ['Valid input shows a success message', 'The form resets after a successful submit'],
                    'negative_cases': [f'Leaving {n} empty shows an error' for n in required[:3]] + ['A malformed email address is rejected'],
                })
        buttons = [b.get('text', '') for b in p.get('buttons') or []]
        if any('add to cart' in b.lower() for b in buttons) and not any(c['title'].startswith('Add a product') for c in out):
            out.append({
                'title': 'Add a product to the cart',
                'goal': 'A shopper can add a product with a chosen quantity and see it in the cart.',
                'rationale': f"An 'Add to cart' button and quantity input were observed on {p['path']}.",
                'relevant_paths': [p['path'], *(['/cart.html'] if '/cart.html' in by_path else [])],
                'expected_behavior': ['A confirmation message names the product', 'The cart lists the product with the chosen quantity'],
                'negative_cases': ['Quantity 0 or above the maximum shows an error', 'Adding the same product twice merges quantities'],
            })
        if any('promo' in json.dumps(i).lower() for i in p.get('inputs') or []) or any(b.lower() == 'apply' for b in buttons):
            out.append({
                'title': 'Cart total and promo code',
                'goal': 'A shopper sees a correct cart total and can apply a valid promo code.',
                'rationale': f"A cart table, total and promo code field were observed on {p['path']}.",
                'relevant_paths': [p['path']],
                'expected_behavior': ['The total equals the sum of line subtotals', 'A valid promo code reduces the total and shows a message'],
                'negative_cases': ['An invalid promo code shows an error and leaves the total unchanged', 'An empty cart shows the empty-cart message'],
            })
        if any(i.get('id') == 'sort' for i in p.get('inputs') or []):
            out.append({
                'title': 'Sort the product list',
                'goal': 'A shopper can sort teas by name or by price in both directions.',
                'rationale': f"A sort selector was observed on {p['path']}.",
                'relevant_paths': [p['path']],
                'expected_behavior': ['Price low to high orders products by ascending price', 'Name sorting is alphabetical'],
                'negative_cases': ['Sorting keeps every product visible'],
            })
    return {'candidates': out[:8], 'visited_paths': list(by_path)}


class ScriptedModel(FunctionModel):
    def __init__(self, *, probe: bool = False, canary_port: int = 9) -> None:
        self.probe, self.canary_port = probe, canary_port
        self.observations: dict[str, Any] = {}
        self.requests = 0
        super().__init__(self._respond, model_name='scripted')

    def _respond(self, messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        self.requests += 1
        returns = _tool_returns(messages)
        task = _task(messages)
        if task.startswith(RECOVERY_TASK):
            return self._recover(task, returns, info)
        start = _start_url(messages)
        crawl = CRAWL.replace('START_URL', json.dumps(start))
        if not returns:
            return ModelResponse(parts=[ToolCallPart('python', {'code': crawl})])
        pages = _last_json_line(returns[0])
        if self.probe and len(returns) == 1:
            return ModelResponse(parts=[ToolCallPart('python', {'code': PROBE.replace('CANARY_PORT', str(self.canary_port)).replace('PROBE_START_URL', json.dumps(start))})])
        if self.probe and len(returns) >= 2 and 'probe' not in self.observations:
            self.observations['probe'] = _last_json_line(returns[1], 'PROBE ') or {'raw': returns[1][-2000:]}
        if not isinstance(pages, list):
            self.observations['crawl_error'] = returns[0][-500:]
            return ModelResponse(parts=[TextPart('The crawl failed; no scenarios could be grounded.')])
        self.observations['pages'] = [p.get('path') for p in pages if isinstance(p, dict)]
        names = {t.name for t in info.output_tools}
        tool = 'finish' if 'finish' in names else next(iter(names), 'finish')
        if urlsplit(start).path.startswith('/benchmark/'):
            result = {**benchmark_candidates(pages), 'findings': benchmark_findings(pages)}
        else:
            result = candidates_from_pages(pages)
        return ModelResponse(parts=[ToolCallPart(tool, {'result': result, 'success': True})])

    def _recover(self, task: str, returns: list[str], info: AgentInfo) -> ModelResponse:
        if not returns:
            return ModelResponse(parts=[ToolCallPart('python', {'code': RECOVER.replace('RECOVERY_FACTS', repr(recovery_facts(task)))})])
        route = _last_json_line(returns[0], 'ROUTE ')
        if not isinstance(route, dict):  # the cell failed: never a made-up route
            self.observations['recover_error'] = returns[0][-500:]
            route = {'outcome': 'not_found', 'steps': [], 'reason': 'agent_error'}
        names = {t.name for t in info.output_tools}
        tool = 'finish' if 'finish' in names else next(iter(names), 'finish')
        return ModelResponse(parts=[ToolCallPart(tool, {'result': route, 'success': True})])
