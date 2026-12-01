"""Capture and verify the extension popup in a temporary Edge profile."""
import json
import os
import re
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
EDGE = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
BROWSER = os.environ.get("XXTCJ_QA_BROWSER", EDGE)
OUTPUT = Path(tempfile.mkdtemp(prefix="xxtcj-ui-"))


def audit_static():
    ids = """status controls progress time media-info play advance mute-now captions rate actual-rate continuous
    mute auto-next resume automation study find-resources save-bookmark resource-list bookmark-list export-format
    export-review export-diagnostics export-captions study-feedback quiz bank preview quiz-status quiz-results
    feedback""".split()
    html = (ROOT / "popup.html").read_text(encoding="utf-8")
    css = (ROOT / "popup.css").read_text(encoding="utf-8")
    assert set(ids) <= set(re.findall(r'\bid="([a-z-]+)"', html))
    assert len(re.findall(r"<script\b", html)) == 4
    base, motion = css.split("@media (prefers-reduced-motion: no-preference)", 1)
    motion_properties = r"\b(?:animation|transition)\s*:"
    assert not re.search(motion_properties, base)
    assert len(re.findall(r"\b(?:animation|transition)\s*:(?!none)", motion)) >= 7
    assert not re.search(r"transition\s*:[^;}]*(?:all|height|width|margin|padding|top|left|font-size)", css)
    assert "prefers-color-scheme: dark" in css and "color-scheme: light dark" in css
    assert not re.search(r"@import|@font-face|https?://", css)
    assert (ROOT / "popup.css").stat().st_size <= 6500 and len(css.splitlines()) <= 320
    manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
    assert manifest.pop("version") == "1.6.4" and manifest.pop("minimum_chrome_version") == "120"
    icons = manifest.pop("icons")
    for size in (16, 32, 48, 128):
        png = (ROOT / icons[str(size)]).read_bytes()
        assert png[:8] == b"\x89PNG\r\n\x1a\n"
        assert all(int.from_bytes(png[offset:offset + 4], "big") == size for offset in (16, 20))
    assert manifest == {
        "manifest_version": 3,
        "name": "edge-学习通之神",
        "description": "学习通静音接播、倍速、字幕、音频播放和章节进度。",
        "permissions": ["storage", "webNavigation", "alarms"],
        "host_permissions": ["https://*.chaoxing.com/*"],
        "optional_host_permissions": ["https://*/*"],
        "content_security_policy": {"extension_pages": "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'"},
        "background": {"service_worker": "background.js"},
        "action": {"default_popup": "popup.html"},
        "content_scripts": [{
            "matches": ["https://*.chaoxing.com/*"],
            "js": ["quiz/core/00-namespace.js", "quiz/core/normalize.js", "quiz/dom/selectors.js",
                   "quiz/dom/detector.js", "quiz/page.js", "course.js"],
            "all_frames": True, "match_origin_as_fallback": True, "run_at": "document_idle",
        }],
    }

    def luminance(hex_code):
        if len(hex_code) == 3:
            hex_code = "".join(char * 2 for char in hex_code)
        rgb = [int(hex_code[i:i + 2], 16) / 255 for i in (0, 2, 4)]
        return sum(weight * (value / 12.92 if value <= 0.04045 else ((value + 0.055) / 1.055) ** 2.4)
                   for weight, value in zip((0.2126, 0.7152, 0.0722), rgb))

    light, dark = css.split("@media (prefers-color-scheme: dark)", 1)
    pairs = [
        ("ink", "page", 4.5), ("ink", "card", 4.5), ("sub", "card", 4.5), ("muted", "card", 4.5),
        ("accent", "card", 4.5), ("on", "accent", 4.5), ("on", "hover", 4.5), ("danger", "page", 4.5),
        ("warning", "page", 4.5), ("border", "card", 3), ("focus", "card", 3), ("focus", "page", 3),
    ]
    for theme, tokens in [("light", light), ("dark", dark)]:
        colors = dict(re.findall(r"--([a-z]+):#([a-fA-F0-9]{3,6})\b", tokens))
        for foreground, background, minimum in pairs:
            low, high = sorted(luminance(colors[key]) for key in (foreground, background))
            ratio = (high + 0.05) / (low + 0.05)
            assert ratio >= minimum, (theme, foreground, background, ratio)
            print(f"{theme} {foreground}/{background}: {ratio:.2f}")


def main():
    audit_static()
    with tempfile.TemporaryDirectory() as profile, sync_playwright() as playwright:
        context = playwright.chromium.launch_persistent_context(
            profile, executable_path=BROWSER, headless=False, viewport={"width": 750, "height": 1200},
            args=["--headless=new", f"--disable-extensions-except={ROOT}", f"--load-extension={ROOT}"],
        )
        try:
            worker = context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker")
            fixture = context.pages[0]
            origin = "https://mooc1.chaoxing.com"
            player_url = origin + "/ananas/modules/video/index.html"
            context.route(origin + "/**", lambda route: route.fulfill(
                content_type="text/html; charset=utf-8",
                body='<iframe src="' + player_url + '"></iframe><button id="prevNextFocusNext">下一节</button>'
                if "/knowledge/cards" in route.request.url else '<video id="video_html5_api" controls></video>',
            ))
            fixture.goto(origin + "/mooc-ans/knowledge/cards?secret=excluded")
            fixture.frame_locator("iframe").locator("video").wait_for()
            tab_id = worker.evaluate("async () => (await chrome.tabs.query({active:true,currentWindow:true}))[0].id")
            initial = worker.evaluate("id => popupAction(id, {type:'status'})", tab_id)
            assert initial["next"] and initial["detection"] == "loading"
            assert len(initial["frames"]) == 2 and all(frame["ok"] for frame in initial["frames"])
            assert "secret" not in str(initial["frames"])
            session = context.new_cdp_session(fixture)
            worlds = []
            session.on("Runtime.executionContextCreated", lambda event: worlds.append(event["context"]))
            session.send("Runtime.enable")
            for world in [item for item in worlds if "学习通之神" in item.get("name", "")]:
                session.send("Runtime.evaluate", {"contextId": world["id"], "expression": """
                   chrome.runtime.onMessage.addListener((message, sender, reply) => {
                       if (message.type === 'auditBroadcast') {
                           document.documentElement.dataset.auditBroadcast = 'received';
                           reply(true);
                       }
                   });
                """})
            worker.evaluate("id => chrome.tabs.sendMessage(id, {type:'auditBroadcast'}, {})", tab_id)
            expect(fixture.locator("html")).to_have_attribute("data-audit-broadcast", "received")
            expect(fixture.frame_locator("iframe").locator("html")).to_have_attribute("data-audit-broadcast", "received")
            print("Untargeted message reached both fixture frames.")
            worker.evaluate("""() => {
                globalThis.nativeTabsSend = chrome.tabs.sendMessage;
                chrome.tabs.sendMessage = (id, msg, options) => msg.type === 'inspect'
                    ? Promise.reject(new Error('No receiving end')) : nativeTabsSend(id, msg, options);
            }""")
            missing = worker.evaluate("id => popupAction(id, {type:'status'})", tab_id)
            assert missing["detection"] == "disconnected" and not any(frame["ok"] for frame in missing["frames"])
            assert missing["errors"][-1]["reason"] == "disconnected"
            worker.evaluate("""() => {
                chrome.tabs.sendMessage = (id, msg, options) => msg.type === 'inspect'
                    ? new Promise(() => {}) : nativeTabsSend(id, msg, options);
            }""")
            stalled = worker.evaluate("id => popupAction(id, {type:'status'})", tab_id)
            assert stalled["detection"] == "timeout" and stalled["errors"][-1]["reason"] == "timeout"
            worker.evaluate("() => { chrome.tabs.sendMessage = nativeTabsSend; }")
            next_button = fixture.locator("#prevNextFocusNext")
            next_button.evaluate("button => { button.hidden = true; }")
            no_next = worker.evaluate("id => popupAction(id, {type:'advance'})", tab_id)
            assert not no_next["ok"] and "下一节" in no_next["message"]
            next_state = worker.evaluate("id => popupAction(id, {type:'status'})", tab_id)
            assert not next_state["next"] and next_state["automation"] == no_next["message"]
            next_button.evaluate("button => { button.hidden = false; }")
            replaced = worker.evaluate("""async id => {
                const before = await inspect(id);
                const read = inspect;
                const key = settingsKey(id);
                await chrome.storage.session.set({[key]: {continuous:true, autoNext:true}});
                inspect = async () => ({...before, top: {...before.top, documentId:'replacement'}});
                try {
                    await follow(id, before, true);
                    return automation.get(id);
                } finally {
                    inspect = read;
                    await chrome.storage.session.remove(key);
                }
            }""", tab_id)
            assert "已切换或断开" in replaced, replaced
            popup = context.new_page()
            popup.goto(worker.url.rsplit("/", 1)[0] + "/popup.html")
            cold = popup.evaluate("""async () => {
                window.sample = {
                    course: true, next: true, site: true, detection: 'ready', count: 4, endedCount: 1,
                    config: { rate: 1.5, continuous: true, resume: true, mute: true, autoNext: true },
                    video: { target: 'sample', kind: 'video', paused: false, ready: true,
                        rate: 1.5, muted: true, time: 256, duration: 720, captions: true }
                };
                const nativeSend = send;
                send = (type, payload) => type === 'status' ? Promise.resolve(window.sample) : nativeSend(type, payload);
                while (polling) await polling;
                const batches = [];
                let frame = 0, interactiveAt;
                const originalWrite = write;
                const nextFrame = requestAnimationFrame;
                requestAnimationFrame = callback => nextFrame(time => {
                    frame++;
                    callback(time);
                });
                write = change => originalWrite(() => {
                    batches[frame - 1] = (batches[frame - 1] || 0) + 1;
                    change();
                    if (interactiveAt === undefined && !controls.hidden && !play.matches(':disabled')) interactiveAt = frame;
                });
                try {
                    await refresh();
                    return { batches, interactiveAt };
                } finally {
                    write = originalWrite;
                    requestAnimationFrame = nextFrame;
                }
            }""")
            assert len(cold["batches"]) >= 2 and max(cold["batches"]) <= 10, cold
            assert cold["interactiveAt"] <= 2, cold
            print(f"First connected render: {cold['batches']} writes per frame, interactive on frame {cold['interactiveAt']}.")
            expect(popup.locator("#play")).to_have_text("暂停")

            for label, scheme, motion, zoom in [
                ("light", "light", "no-preference", 1),
                ("dark", "dark", "no-preference", 1),
                ("zoom-200", "light", "no-preference", 2),
                ("reduced-motion", "light", "reduce", 1),
            ]:
                popup.emulate_media(color_scheme=scheme, reduced_motion=motion)
                effective_zoom = popup.evaluate("""async zoom => {
                    const tab = await chrome.tabs.getCurrent();
                    await chrome.tabs.setZoom(tab.id, zoom);
                    return chrome.tabs.getZoom(tab.id);
                }""", zoom)
                assert effective_zoom == zoom
                popup.locator("#study summary").click()
                assert popup.evaluate("document.querySelector('main').scrollWidth === document.querySelector('main').clientWidth")
                assert popup.evaluate("getComputedStyle(document.querySelector('.panel-body')).overflowY === 'visible'")
                if motion == "reduce":
                    assert popup.evaluate("document.getAnimations().length") == 0
                if BROWSER == EDGE:
                    popup.locator("main").screenshot(path=OUTPUT / f"{label}.png", animations="disabled")
                popup.locator("#study summary").click()

            popup.locator("#study summary").focus()
            popup.keyboard.press("Enter")
            expect(popup.locator("#study")).to_have_attribute("open", "")
            popup.keyboard.press("Tab")
            assert popup.evaluate("document.activeElement.id") == "find-resources"
            popup.locator("#quiz summary").focus()
            popup.keyboard.press("Space")
            expect(popup.locator("#quiz")).to_have_attribute("open", "")
            assert popup.locator("#study").get_attribute("open") is None
            assert popup.locator("#quiz summary").evaluate("el => getComputedStyle(el).outlineStyle") == "solid"
            assert "progressbar" in popup.locator("header").aria_snapshot()

            popup.evaluate("""() => {
                window.statusWrites = 0;
                new MutationObserver(records => statusWrites += records.length)
                    .observe(document.querySelector('#status'), {childList:true, subtree:true});
            }""")
            popup.wait_for_timeout(10200)
            assert popup.evaluate("statusWrites") == 0
            steady_writes = popup.evaluate("""async () => {
                let writes = 0;
                const observer = new MutationObserver(records => writes += records.length);
                observer.observe(document.querySelector('main'), { attributes:true, subtree:true, childList:true });
                sample.video.time += 2;
                await refresh();
                await Promise.resolve();
                observer.disconnect();
                return writes;
            }""")
            assert steady_writes <= 10
            print(f"Steady playback poll changed {steady_writes} DOM entries.")
            alert_writes = popup.evaluate("""async () => {
                let writes = 0;
                const alert = document.querySelector('#feedback');
                const observer = new MutationObserver(records => writes += records.length);
                observer.observe(alert, {childList:true, subtree:true});
                const previous = send;
                send = (type, payload) => type === 'pause' ?
                    Promise.resolve({ok:false, message:'播放器无响应'}) : previous(type, payload);
                await act('pause', {target:playTarget});
                await refresh();
                await refresh();
                observer.disconnect();
                send = previous;
                return writes;
            }""")
            assert alert_writes == 1
            assert "alert: 播放器无响应" in popup.locator("#feedback").aria_snapshot()
            cleared_feedback = popup.evaluate("""async () => {
                const previous = send;
                send = (type, payload) => type === 'pause' ? Promise.resolve({ok:true}) : previous(type, payload);
                try { await act('pause', {target:playTarget}); }
                finally { send = previous; }
                return document.querySelector('#feedback').textContent;
            }""")
            assert cleared_feedback == ""
            for mode, message in [
                ("disconnected", "未连上播放器"),
                ("loading", "正在等待课程播放器"),
                ("timeout", "播放器无响应"),
            ]:
                popup.evaluate("mode => { Object.assign(sample, { detection: mode, count: 0, video: null }); return refresh(); }", mode)
                expect(popup.locator("#status")).to_contain_text(message)
                expect(popup.get_by_role("button", name="重试")).to_be_visible()

            bank = popup.locator("#bank")
            for name, contents, message in [
                ("large.json", b" " * (8 * 1024 * 1024 + 1), "不超过 8 MB"),
                ("invalid.json", b"[", "无法读取题库"),
            ]:
                bank.set_input_files({"name": name, "mimeType": "application/json", "buffer": contents})
                expect(popup.locator("#quiz-status")).to_contain_text(message)

            bank_data = json.dumps([{"stem": "示例题", "type": "single", "choice": ["A"]}], ensure_ascii=False).encode()
            worker.evaluate("""() => {
                globalThis.setBankStorage = chrome.storage.local.set;
                chrome.storage.local.set = async () => { throw new Error('QUOTA_BYTES exceeded'); };
            }""")
            popup.once("dialog", lambda dialog: dialog.accept())
            bank.set_input_files({"name": "quota.json", "mimeType": "application/json", "buffer": bank_data})
            expect(popup.locator("#quiz-status")).to_contain_text("超过存储配额")
            worker.evaluate("() => { chrome.storage.local.set = setBankStorage; }")
            popup.once("dialog", lambda dialog: dialog.accept())
            bank.set_input_files({"name": "valid.json", "mimeType": "application/json", "buffer": bank_data})
            expect(popup.locator(".bank-count")).to_have_text("已装 1 条")
            prefix = bank_data[:-2] + b', "source": "'
            suffix = b'"}]'
            large_bank = prefix + b"x" * (8 * 1024 * 1024 - len(prefix) - len(suffix)) + suffix
            confirmations = []
            popup.once("dialog", lambda dialog: (confirmations.append(dialog.message), dialog.accept()))
            bank.set_input_files({"name": "8-mib.json", "mimeType": "application/json", "buffer": large_bank})
            expect(bank).to_be_enabled(timeout=15000)
            expect(popup.locator("#quiz-status")).to_contain_text("已替换题库。有效 1 条")
            assert confirmations and "有效 1 条" in confirmations[0]
            stored = worker.evaluate("async () => (await chrome.storage.local.get('quizBank')).quizBank.map(row => ({type: row.type, stem: row.rawStem, size: row.source?.length}))")
            assert len(stored) == 1 and stored[0]["stem"] == "示例题" and stored[0]["size"] > 8_000_000

            popup.evaluate("""() => {
                const original = send;
                send = (type, payload) => type === 'quizPreview' ? Promise.resolve({
                    ok: true, total: 3, token: 'review-fixture', matches: [
                        {type:'single', stem:'样例题', answer:'A'},
                        {type:'multiple', stem:'样例多选', answer:'A、B'},
                        {type:'fill', stem:'长'.repeat(256) + 'practice'.repeat(30), answer:'示例'}
                    ]
                }) : original(type, payload);
            }""")
            popup.locator("#preview").click()
            rows = popup.locator("#quiz-results li")
            expect(rows).to_have_count(3)
            for index, label in enumerate(("单选", "多选", "填空")):
                expect(rows.nth(index).locator(".badge")).to_have_text([label, "精确"])
                assert rows.nth(index).evaluate("el => getComputedStyle(el).display") == "list-item"
            assert popup.locator("#quiz-results").evaluate("el => getComputedStyle(el).listStyleType") == "decimal"
            assert popup.locator("main").evaluate("el => el.scrollWidth === el.clientWidth")

            popup.evaluate("state => { window.sample = state; return refresh(); }", missing)
            popup.locator("#study summary").click()
            with popup.expect_download() as report_download:
                popup.locator("#export-diagnostics").click()
            report = json.loads(report_download.value.path().read_text(encoding="utf-8"))
            assert report["frames"] == [{k: frame[k] for k in ("frameId", "ok", "ready", "next")} for frame in missing["frames"]]
            assert report["errors"] == missing["errors"]
            assert "secret" not in json.dumps(report)
            assert sum(not frame["ok"] for frame in report["frames"]) == 2
            print("Verified unavailable next chapter, cleared error, three review badges and downloaded redacted diagnostics.")

            cadence = context.new_page()
            cadence.goto(worker.url.rsplit("/", 1)[0] + "/popup.html")
            timing = cadence.evaluate("""async () => {
                while (polling) await polling;
                let timer;
                const interval = setInterval;
                setInterval = (callback, delay) => { timer = {callback, delay}; };
                try { await init(); } finally { setInterval = interval; }
                const actualNow = Date.now;
                let now = actualNow(), mode = 'ready', calls = 0, settle;
                const original = chrome.runtime.sendMessage;
                Date.now = () => now;
                chrome.runtime.sendMessage = message => {
                    if (message.type !== 'status') return original(message);
                    calls++;
                    if (mode === 'hold') return new Promise(resolve => { settle = resolve; });
                    return Promise.resolve({course:true, site:true, next:false, detection:mode,
                        config:{rate:1}, count:0});
                };
                const tick = async () => { now += timer.delay; timer.callback(); await polling; return calls; };
                try {
                    await refresh();
                    const ready = await tick();
                    mode = 'disconnected';
                    const disconnected = [await tick(), await tick(), await tick()];
                    mode = 'hold';
                    const beginning = performance.now();
                    const first = refresh();
                    await refresh();
                    const inFlight = calls;
                    await first;
                    const elapsed = performance.now() - beginning;
                    settle({course:false,site:false});
                    return {interval:timer.delay, ready, disconnected, inFlight, elapsed, timeout:status.textContent};
                } finally {
                    Date.now = actualNow;
                    chrome.runtime.sendMessage = original;
                }
            }""")
            assert timing["interval"] == 2000 and timing["ready"] == 2, timing
            assert timing["disconnected"] == [3, 3, 4], timing
            assert timing["inFlight"] == 5, timing
            assert 4000 <= timing["elapsed"] <= 6000 and "无响应" in timing["timeout"], timing
            print(f"Verified 2 s poll, 4 s retry, single flight and timeout in {timing['elapsed']:.0f} ms.")

            print("Chromium UI: no horizontal scrolling, keyboard focus, exclusive panels, "
                  "reduced motion, stable live regions, 3 failure states, 3 import failures, and successful import.")
            print(popup.evaluate("navigator.userAgent"))
        finally:
            context.close()


if __name__ == "__main__":
    print(f"QA output: {OUTPUT}")
    main()
