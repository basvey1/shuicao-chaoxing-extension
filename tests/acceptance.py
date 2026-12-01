import base64, io, tempfile, wave, os
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
root=Path(__file__).resolve().parents[1]
edge=os.getenv('EDGE_PATH',r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe')
origin='https://mooc1.chaoxing.com'
def audio(seconds):
 b=io.BytesIO()
 with wave.open(b,'wb') as f:
  f.setparams((1,1,8000,0,'NONE','not compressed'))
  f.writeframes(bytes([128])*8000*seconds)
 return 'data:audio/wav;base64,'+base64.b64encode(b.getvalue()).decode()
with tempfile.TemporaryDirectory() as profile, sync_playwright() as p:
 context=p.chromium.launch_persistent_context(profile, executable_path=edge, headless=True,args=[f'--disable-extensions-except={root}',f'--load-extension={root}','--autoplay-policy=no-user-gesture-required'])
 try:
  worker=context.service_workers[0] if context.service_workers else context.wait_for_event('serviceworker')
  ext=worker.url.rsplit('/',1)[0]
  print('Extension',worker.evaluate('chrome.runtime.getManifest().version'), 'Edge',context.browser.version if context.browser else edge,flush=True)
  calls=[]
  def model(route):
   import json
   data=route.request.post_data_json
   payload=json.loads(data['messages'][1]['content'])
   calls.append((route.request.headers.get('authorization'),payload))
   route.fulfill(json={'choices':[{'message':{'content':json.dumps({'type':'fill','values':['OK' if len(calls)==1 else '8']})}}]})
  context.route('https://fixture.example/**',model)
  page=context.new_page()
  page.on('dialog',lambda d:d.accept())
  page.goto(ext+'/practice.html?settings=model')
  page.evaluate("chrome.permissions.request = async () => true; chrome.permissions.contains = async () => true")
  page.locator('#model-mode').select_option('direct')
  page.locator('#model-url').fill('https://fixture.example/prefix/v1')
  page.locator('#model-id').fill('fixture')
  page.locator('#model-key').fill('mock-key')
  page.locator('#model-save').click()
  expect(page.locator('#model-status')).to_contain_text('已保存非敏感设置')
  page.locator('#model-test').click()
  expect(page.locator('#model-status')).to_have_text('测试成功')
  page.locator('#bank-import').set_input_files({'name':'sample.json','mimeType':'application/json','buffer':b'[{"type":"fill","stem":"Bytes?","blanks":["8"]}]'})
  expect(page.locator('#status')).to_contain_text('已替换题库')
  page.locator('#setup > button').click()
  page.locator('#model-preview').evaluate("(e)=>e.closest('details').open=true")
  page.locator('#model-consent').check()
  page.locator('#model-request').click()
  expect(page.locator('#model-answer')).to_contain_text('未验证')
  page.locator('#model-apply').click()
  expect(page.locator('#question input')).to_have_value('8')
  page.locator('#question input').fill('manual draft')
  page.wait_for_function("async () => (await practice('open')).attempt.drafts[0].values[0] === 'manual draft'")
  page.reload()
  expect(page.locator('#model-key')).to_have_value('')
  expect(page.locator('#model-url')).to_have_value('https://fixture.example/prefix/v1/chat/completions')
  expect(page.locator('#question input')).to_have_value('manual draft')
  assert len(calls)==2 and calls[1][0]=='Bearer mock-key'
  print('Mock model, adoption, no key after refresh, draft restored',flush=True)
  def course(route):
   url=route.request.url
   if 'studentstudy' in url:
    c=2 if url.endswith('=2') else 1
    html=f'<iframe src="{origin}/ananas/modules/video/index.html?chapter={c}"></iframe><a class="nextChapter" href="?chapter=2">Next</a>'
   else:
    c=2 if url.endswith('=2') else 1
    html=f'<video controls id="video_html5_api"></video><script>setTimeout(()=>document.querySelector("video").src={audio(4 if c==1 else 9)!r},{0 if c==1 else 2400});</script>'
   route.fulfill(body=html,content_type='text/html')
  context.route(origin+'/**',course)
  site=context.new_page()
  site.goto(origin+'/mycourse/studentstudy?chapter=1')
  player=site.frame_locator('iframe').locator('video')
  player.wait_for()
  tab=worker.evaluate("async url => (await chrome.tabs.query({url}))[0].id",site.url)
  popup=context.new_page()
  popup.goto(ext+'/popup.html')
  popup.evaluate('id => { tabId=id; return refresh(); }',tab)
  popup.locator('#continuous').check()
  expect(popup.locator('#play')).to_have_text('暂停')
  popup.close()
  site.wait_for_url('**=2',timeout=18000)

  import time
  deadline=time.monotonic()+15
  while time.monotonic()<deadline:
   if player.evaluate('v=>v.currentTime')>.2: break
   site.wait_for_timeout(250)
  else: raise AssertionError('second chapter did not play')
  print('Closed popup: next chapter played after delayed media load',flush=True)
 finally: context.close()
