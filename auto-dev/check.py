#!/usr/bin/python3
"""Run one idle check, serialized by yonder-auto-dev.service."""
import json
import subprocess
from http.client import HTTPConnection
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PROMPT = '继续开发，完成后git提交并推送，一次可以开发多个功能，加速推进'


def api(path, payload=None):
    conn = HTTPConnection('127.0.0.1', 30141, timeout=30)
    try:
        headers = {'Origin': 'http://127.0.0.1:30141'}
        body = None
        if payload is not None:
            body = json.dumps(payload).encode()
            headers['Content-Type'] = 'application/json'
        conn.request('GET' if body is None else 'POST', '/api/' + path, body, headers)
        response = conn.getresponse()
        if response.status != 200:
            raise RuntimeError(f'{path}: HTTP {response.status}')
        return json.load(response)
    finally:
        conn.close()


def busy():
    listing = api('sessions')
    sessions = {s['id']: s for s in listing['sessions']}
    state = api('agent/running')
    for field in ('runningSessionIds', 'awaitingInputSessionIds', 'subagentsActiveSessionIds'):
        for sid in state[field]:
            # A session may have started since the listing. Wait for the next tick.
            session = sessions.get(sid)
            if not session or not session.get('cwd'):
                return '无法确认活动会话的目录'
            paths = (session['cwd'], session.get('projectRoot'), session.get('projectKey'))
            if any(Path(p).resolve().is_relative_to(ROOT) for p in paths if p):
                return f'{ROOT.name} 会话占用中：{sid}'
    return None


def main():
    status = subprocess.check_output(
        ['git', '--no-optional-locks', 'status', '--porcelain=v1', '--branch', '--untracked-files=normal'],
        cwd=ROOT,
    )
    if status != b'## main...origin/main\n':
        print('跳过：工作区不干净、分支不是 main 或与本地 origin/main 不一致')
        return
    reason = busy()
    if reason:
        print('跳过：' + reason)
        return
    result = api('agent/new', {
        'cwd': str(ROOT), 'type': 'prompt', 'message': PROMPT,
        'provider': 'axon', 'modelId': 'gpt-6.3-astra', 'thinkingLevel': 'high',
    })
    if not result.get('success') or not result.get('sessionId'):
        raise RuntimeError('Pi Web 未确认接收，等待下次检查')
    print('已发送到新会话：' + result['sessionId'])


if __name__ == '__main__':
    main()
