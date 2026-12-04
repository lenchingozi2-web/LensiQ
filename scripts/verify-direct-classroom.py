"""Exercise the deployed direct tutor through its authenticated student APIs.

Use one disposable account and tiny synthetic notes. Never touch learner files.
The server supplies all model credentials; this client never retrieves them.
"""
import http.cookiejar
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

APP = 'https://www.lenxiq.online'
DB = 'https://hixvbcrrklyajhkyliay.supabase.co'
KEY = os.environ['SUPABASE_SERVICE_ROLE_KEY']
if os.environ.get('NEXT_PUBLIC_SUPABASE_URL', '').rstrip('/') != DB:
    raise RuntimeError('Wrong validation project')
cookie_jar = http.cookiejar.CookieJar()
browser = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cookie_jar))
report = {'checks': [], 'timingsSeconds': {}}
user_id = syllabus_id = session_id = None
storage_paths = []


def request(path, body=None, *, service=False, method=None, raw=None, headers=None):
    url = (DB if service else APP) + path
    hdr = {'Origin': APP, 'User-Agent': 'LenxiQ-Direct-Class-Validation/1.0', **(headers or {})}
    if service:
        hdr.update({'apikey': KEY, 'Authorization': 'Bearer ' + KEY})
    if body is not None:
        raw = json.dumps(body).encode()
        hdr['Content-Type'] = 'application/json'
    req = urllib.request.Request(url, data=raw, method=method or ('POST' if raw is not None else 'GET'), headers=hdr)
    try:
        with (urllib.request.urlopen if service else browser.open)(req, timeout=60) as response:
            data = response.read()
            return json.loads(data) if data and 'json' in response.headers.get('content-type', '') else data
    except urllib.error.HTTPError as error:
        # Application error messages contain stage/provider status, never credentials.
        detail = ''
        if not service:
            try:
                detail = str(json.loads(error.read()).get('error', ''))[:650]
            except Exception:
                pass
        raise RuntimeError(f'HTTP {error.code} at {path.split("?")[0]}: {detail}') from None


def checked(name, fn):
    began = time.monotonic()
    value = fn()
    report['checks'].append(name)
    report['timingsSeconds'][name] = round(time.monotonic() - began, 2)
    print('PASS ' + name, flush=True)
    return value


def upload_course(uploaded_text=None):
    global syllabus_id
    # The actual no-upload entry first requests a course lesson, then compiles it
    # using the same ephemeral document pipeline as a student's notes.
    if uploaded_text is None:
        source = request('/api/rag/ingest-batch', {'action': 'course', 'course': 'Anatomical Pathology', 'focus': 'Acute inflammation: vascular permeability, oedema and neutrophil recruitment'})
        text = source.get('text', '')
        if len(text) < 700 or source.get('sourceMode') != 'course-knowledge-and-bank':
            raise RuntimeError('Course entry returned no usable teaching evidence')
    else:
        text = uploaded_text
    payload = text.encode()
    prepared = request('/api/rag/ingest-batch', {'action': 'prepare', 'files': [{'name': 'Direct tutor test.txt', 'size': len(payload), 'type': 'text/plain'}]})
    syllabus_id = prepared['syllabusId']
    upload = prepared['uploads'][0]
    storage_paths.append(upload['path'])
    boundary = 'lenxiq' + uuid.uuid4().hex
    multipart = (f'--{boundary}\r\nContent-Disposition: form-data; name="cacheControl"\r\n\r\n3600\r\n'
                 f'--{boundary}\r\nContent-Disposition: form-data; name=""; filename="Direct tutor test.txt"\r\nContent-Type: text/plain\r\n\r\n').encode() + payload + f'\r\n--{boundary}--\r\n'.encode()
    request('/storage/v1/object/upload/sign/study-documents/' + urllib.parse.quote(upload['path'], safe='/') + '?token=' + urllib.parse.quote(upload['token'], safe=''),
            service=True, method='PUT', raw=multipart, headers={'Content-Type': 'multipart/form-data; boundary=' + boundary, 'x-upsert': 'false'})
    request('/api/rag/ingest-batch', {'action': 'confirm', 'documentId': upload['documentId']})
    def step(action, **extra):
        return request('/api/rag/compile-syllabus', {'syllabusId': syllabus_id, 'action': action, **extra})
    step('prepare')
    offset, concepts = 0, []
    for _ in range(10):
        part = step('parse', itemId=upload['documentId'], offset=offset)
        concepts.extend(part.get('ids', []))
        if part.get('done'):
            break
        offset = part['next']
    else:
        raise RuntimeError('Small course fixture exceeded its indexing budget')
    step('publish')
    if not concepts:
        rows = request('/rest/v1/syllabus_concept_nodes?select=id&syllabus_id=eq.' + syllabus_id + '&user_id=eq.' + user_id + '&node_type=eq.concept&order=sort_order&limit=2', service=True)
        concepts = [row['id'] for row in rows]
    if not concepts:
        raise RuntimeError('No teachable course concepts')
    step('lesson', itemId=concepts[0])
    if uploaded_text is not None:
        # A second call exercises the saved opening plan rather than regenerating it.
        step('lesson', itemId=concepts[0])
        request('/api/rag/cleanup', {'action': 'purge-syllabus', 'syllabusId': syllabus_id})



def decoded_speech(text):
    audio = request('/api/live-class/speak', {'text': text, 'sessionId': session_id, 'voiceModel': 'max_hours:male', 'mode': 'max_hours'})
    if not isinstance(audio, bytes) or len(audio) < 300:
        raise RuntimeError('No MP3 audio was returned')
    with tempfile.TemporaryDirectory() as temp:
        path = Path(temp) / 'tutor.mp3'
        path.write_bytes(audio)
        result = subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', str(path)], capture_output=True, text=True, check=True)
        if float(result.stdout.strip()) <= 0.2:
            raise RuntimeError('Audio has no usable duration')


def transcribed_question():
    with tempfile.TemporaryDirectory() as temp:
        path = Path(temp) / 'question.wav'
        subprocess.run(['espeak-ng', '-s', '155', '-w', str(path), 'Why does tissue swell during inflammation?'], check=True, capture_output=True)
        boundary = 'lenxiq' + uuid.uuid4().hex
        data = (f'--{boundary}\r\nContent-Disposition: form-data; name="audio"; filename="question.wav"\r\nContent-Type: audio/wav\r\n\r\n').encode() + path.read_bytes() + f'\r\n--{boundary}--\r\n'.encode()
        result = request('/api/live-class/transcribe', raw=data, headers={'Content-Type': 'multipart/form-data; boundary=' + boundary})
        transcript = result.get('transcript', '').strip()
        if len(transcript) < 10:
            raise RuntimeError('Recorded question returned no usable transcription')
        return transcript


def browser_audio():
    # The HTTP client/ffprobe check does not exercise Chrome content decoding,
    # blob downloads or media playback. Keep those boundaries in the live check.
    from playwright.sync_api import sync_playwright
    with sync_playwright() as playwright:
        chrome = playwright.chromium.launch(args=['--autoplay-policy=document-user-activation-required'])
        try:
            context = chrome.new_context(viewport={'width': 360, 'height': 800}, is_mobile=True, has_touch=True)
            context.add_cookies([{'name': cookie.name, 'value': cookie.value, 'domain': cookie.domain,
                'path': cookie.path, 'secure': cookie.secure, 'httpOnly': cookie.has_nonstandard_attr('HttpOnly'),
                'sameSite': 'Lax', 'expires': cookie.expires if cookie.expires is not None else -1}
                for cookie in cookie_jar if cookie.domain.lstrip('.') == 'www.lenxiq.online'])
            page = context.new_page()
            # Keep the browser media probe on an isolated same-origin page.
            # React hydration/navigation must not remove the injected test button
            # or reset its result while the real authenticated audio API runs.
            probe_url = APP + '/__direct_audio_validation'
            page.route(probe_url, lambda route: route.fulfill(status=200, content_type='text/html',
                body='<!doctype html><html><head><title>Classroom audio validation</title></head><body></body></html>'))
            page.goto(probe_url, wait_until='domcontentloaded', timeout=45000)
            page.evaluate("""() => {
                const button = document.createElement('button');
                button.textContent = 'Verify tutor audio';
                Object.assign(button.style, {position:'fixed',top:'0',left:'0',zIndex:'99999'});
                button.onclick = async () => {
                    let audio, url;
                    try {
                        const response = await fetch('/api/live-class/speak', {method:'POST',headers:{'content-type':'application/json'},
                            body:JSON.stringify({text:'Cells enlarge to increase organ function.',mode:'max_hours',voiceModel:'max_hours:male'}),signal:AbortSignal.timeout(35000)});
                        if (!response.ok) throw new Error('Audio HTTP ' + response.status);
                        const blob = await response.blob();
                        if (!blob.size || !blob.type.startsWith('audio/')) throw new Error('No browser audio bytes');
                        url = URL.createObjectURL(blob); audio = new Audio(url);
                        await new Promise((resolve,reject) => {
                            const timer = setTimeout(() => reject(new Error('Playback deadline exceeded')), 15000);
                            audio.onerror = () => {clearTimeout(timer);reject(new Error('Browser media decode failed'));};
                            audio.onplaying = () => setTimeout(() => {clearTimeout(timer);resolve();}, 200);
                            audio.play().catch(error => {clearTimeout(timer);reject(error);});
                        });
                        if (!(audio.currentTime > 0) || !(audio.duration > 0)) throw new Error('Playback did not advance');
                        window.audioValidation = {ok:true,bytes:blob.size,duration:audio.duration,advanced:audio.currentTime};
                    } catch (error) {window.audioValidation = {ok:false,error:error.message};}
                    finally {audio?.pause();if(url)URL.revokeObjectURL(url);button.remove();}
                };
                document.body.append(button);
            }""")
            page.get_by_role('button', name='Verify tutor audio', exact=True).click()
            page.wait_for_function('window.audioValidation !== undefined', timeout=55000)
            result = page.evaluate('window.audioValidation')
            if not result.get('ok'):
                raise RuntimeError('Chrome audio download/playback failed: ' + result.get('error', 'unknown'))
            report['browserAudio'] = result
        finally:
            chrome.close()


def main():
    global user_id, session_id
    email = 'lenxiq-direct-test-' + uuid.uuid4().hex + '@example.invalid'
    password = secrets.token_urlsafe(40)
    created = request('/auth/v1/admin/users', {'email': email, 'password': password, 'email_confirm': True,
        'app_metadata': {'lenxiq_live_validation': True}}, service=True)
    user_id = created.get('id') or created.get('user', {}).get('id')
    if not user_id:
        raise RuntimeError('No disposable validation account')
    # Open access is the current product policy; exercise an ordinary student.
    request('/auth/password', raw=urllib.parse.urlencode({'email': email, 'password': password, 'next': '/voice?mode=class'}).encode(), headers={'Content-Type': 'application/x-www-form-urlencoded'})
    configuration = request('/api/live-class/speak')
    if not configuration.get('deepgramConfigured') or not configuration.get('groqConfigured'):
        raise RuntimeError('A direct tutor provider is not configured')
    report['checks'].append('AUTHENTICATED_DIRECT_PROVIDER_CONFIGURATION')
    checked('UPLOADED_PHARMACOLOGY_SOURCE_COVERAGE_AND_RESUME', lambda: upload_course('''# Introduction to autonomic pharmacology
The autonomic nervous system regulates involuntary functions in smooth muscle, cardiac muscle and glands.
The sympathetic and parasympathetic divisions often have opposing effects on the same organ.
All autonomic preganglionic neurons release acetylcholine at nicotinic receptors in autonomic ganglia.
Most sympathetic postganglionic neurons release noradrenaline at adrenergic receptors.
Sympathetic fibres supplying sweat glands are an exception: they release acetylcholine acting at muscarinic receptors.
Parasympathetic postganglionic neurons release acetylcholine at muscarinic receptors on effector organs.
The adrenal medulla receives preganglionic sympathetic fibres and releases catecholamines into the circulation.
Atropine blocks muscarinic receptors; it does not block nicotinic receptors at ordinary therapeutic concentrations.
Beta-2 receptor activation relaxes bronchial smooth muscle, whereas muscarinic receptor activation promotes bronchoconstriction.
Non-selective beta blockers can worsen bronchospasm and should be avoided in susceptible patients with asthma.
'''))
    checked('COURSE_ENTRY_UPLOAD_INDEX_AND_FIRST_EXPLANATION', upload_course)
    conversation = request('/api/teaching/conversations', {'courseName': 'Anatomical Pathology', 'title': 'Disposable direct classroom verification', 'sessionType': 'live_class'})
    reservation = request('/api/live-class/session', {'courseName': 'Anatomical Pathology', 'syllabusId': syllabus_id, 'conversationId': conversation['conversation']['id']})
    session_id = reservation['sessionId']
    def lesson(action, **values):
        return request('/api/live-class/orchestrate', {'action': action, 'sessionId': session_id, 'transport': 'direct-deepgram', **values})
    boot = lesson('bootstrap', syllabusId=syllabus_id, sourceMode='course')
    start = checked('DIRECT_BOOTSTRAP_AND_FIRST_PACKET', lambda: lesson('start', stateVersion=boot['state']['state_version']))
    packet = start.get('packet', {})
    cues = packet.get('visual_cues', [])
    if len(cues) < 2 or any(not cue.get('steps') for cue in cues):
        raise RuntimeError('No progressive teaching cues')
    checked('DEEPGRAM_MP3_DECODED', lambda: decoded_speech(cues[0]['spoken_text']))
    question = checked('RECORDED_QUESTION_TRANSCRIBED', transcribed_question)
    answer = checked('QUESTION_ANSWER_AND_WHITEBOARD_NOTES', lambda: request('/api/live-class/answer', {'sessionId': session_id, 'question': question}))
    if len(answer.get('answer', '')) < 30 or not answer.get('notes') or not answer.get('resumeBridge') or answer.get('sourceMode') != 'course':
        raise RuntimeError('Question returned no explanation or board notes')
    beyond = checked('NO_UPLOAD_COURSE_QUESTION_BEYOND_CURRENT_PASSAGE', lambda: request('/api/live-class/answer', {'sessionId': session_id, 'question': 'Why does chronic inflammation cause fibrosis, and how is this different from acute swelling?'}))
    if beyond.get('sourceMode') != 'course' or len(beyond.get('answer','')) < 100:
        raise RuntimeError('Course-only question was not answered in course mode')
    checked('ANSWER_MP3_DECODED', lambda: decoded_speech(answer['answer'][:800]))
    checked('BOUNDED_DIRECT_LOOKAHEAD_WITHOUT_CURSOR_CHANGE', lambda: lesson('prepare_next', stateVersion=start['state']['state_version']))
    unchanged = lesson('state')['state']
    if any(unchanged[key] != start['state'][key] for key in ['cursor', 'current_node_id', 'state_version']):
        raise RuntimeError('Answer changed the lesson position')
    report['checks'].append('QUESTION_PRESERVED_LESSON_CURSOR')
    if packet.get('segment_count', 1) > 1:
        advanced = lesson('segment', stateVersion=unchanged['state_version'], segmentIndex=1)
        if advanced.get('packet', {}).get('segment_index') != 1:
            raise RuntimeError('Did not advance to the next teaching segment')
    else:
        advanced = lesson('next', stateVersion=unchanged['state_version'])
        if advanced['state']['cursor'] <= unchanged['cursor'] and advanced['state']['phase'] != 'COMPLETED':
            raise RuntimeError('Did not advance to the next concept')
    report['checks'].append('ORDERED_SEGMENT_OR_CONCEPT_PROGRESSION')
    checked('CHROME_MOBILE_AUDIO_FETCH_BLOB_DECODE_AND_PLAYBACK', browser_audio)
    request('/api/live-class/session', {'sessionId': session_id, 'durationSeconds': 0}, method='DELETE')
    rows = request('/rest/v1/study_syllabi?select=status&user_id=eq.' + user_id + '&id=eq.' + syllabus_id, service=True)
    if rows and rows[0]['status'] != 'purged':
        raise RuntimeError('Temporary syllabus was not purged on class end')
    report['checks'].append('SESSION_END_AND_EPHEMERAL_PURGE')


failure = None
try:
    main()
except Exception as error:
    failure = f'{type(error).__name__}: {error}'
    report['error'] = failure
finally:
    if user_id:
        cleanup_errors = []
        operations = []
        if session_id:
            operations.append(lambda: request('/api/live-class/session', {'sessionId': session_id, 'durationSeconds': 0}, method='DELETE'))
        if storage_paths:
            operations.append(lambda: request('/storage/v1/object/study-documents', {'prefixes': storage_paths}, service=True, method='DELETE'))
        operations.append(lambda: request('/auth/v1/admin/users/' + user_id, service=True, method='DELETE'))
        for operation in operations:
            try:
                operation()
            except Exception as error:
                cleanup_errors.append(str(error))
        if cleanup_errors:
            report['cleanupError'] = cleanup_errors
            failure = failure or 'Disposable fixture cleanup failed'
        else:
            report['checks'].append('DISPOSABLE_ACCOUNT_AND_FILES_REMOVED')
    Path('direct-classroom-validation.json').write_text(json.dumps(report, indent=2))
    print(json.dumps(report), flush=True)
if failure:
    raise RuntimeError(failure)
