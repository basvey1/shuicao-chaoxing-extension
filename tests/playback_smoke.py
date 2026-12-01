"""Run with Python and Playwright installed. Uses a temporary Edge profile."""
import base64
import io
import os
import tempfile
import wave
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


EXTENSION = Path(__file__).resolve().parents[1]
EDGE = Path(os.environ.get("EDGE_PATH", r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"))
ORIGIN = "https://mooc1.chaoxing.com"
COURSE = ORIGIN + "/mycourse/studentstudy"
CARDS = ORIGIN + "/mooc-ans/knowledge/cards"
PLAYER = ORIGIN + "/ananas/modules/video/index.html"


def media_source():
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as output:
        output.setparams((1, 1, 8000, 0, "NONE", "not compressed"))
        output.writeframes(bytes([128]) * 8000 * 15)
    return "data:audio/wav;base64," + base64.b64encode(buffer.getvalue()).decode()


def run():
    source = media_source()
    with tempfile.TemporaryDirectory() as profile, sync_playwright() as playwright:
        context = playwright.chromium.launch_persistent_context(
            profile,
            executable_path=EDGE,
            headless=True,
            args=[f"--disable-extensions-except={EXTENSION}", f"--load-extension={EXTENSION}"],
        )
        try:
            worker = context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker")

            def respond(route):
                url = route.request.url
                if url.startswith(COURSE):
                    chapter = 2 if url.endswith("=2") else 1
                    body = (
                        f'<audio controls src="{source}"></audio>'
                        f'<iframe src="{CARDS}?chapter={chapter}"></iframe>'
                        '<a class="nextChapter" href="?chapter=2">下一节</a>'
                    )
                elif url.startswith(CARDS):
                    body = f'<iframe src="{PLAYER}?chapter={url[-1]}"></iframe>'
                else:
                    body = (
                        '<div class="video-js"><video id="video_html5_api" controls></video></div>'
                        f'<video class="vjs-tech" controls src="{source}"></video>'
                    )
                route.fulfill(body=body, content_type="text/html; charset=utf-8")

            context.route(ORIGIN + "/**", respond)
            page = context.pages[0]
            page.goto(COURSE + "?chapter=1")
            player = page.frame_locator("iframe").frame_locator("iframe").locator("#video_html5_api")
            player.wait_for()
            tab_id = worker.evaluate("async () => (await chrome.tabs.query({active:true,currentWindow:true}))[0].id")
            popup = context.new_page()
            popup.goto(worker.url.rsplit("/", 1)[0] + "/popup.html")
            popup.evaluate("id => { tabId = id; return refresh(); }", tab_id)
            expect(popup.locator("#status")).to_have_text("本节媒体已播完 0 / 1 项")
            expect(popup.locator("#media-info")).to_contain_text("播放器加载中")
            player.evaluate("(video, src) => setTimeout(() => { video.src = src; }, 1500)", source)
            popup.locator("#play").click()
            expect(popup.locator("#play")).to_have_text("暂停")
            assert player.evaluate("video => video.currentTime") > 0.08
            assert page.locator("audio").evaluate("audio => audio.paused")
            assert page.frame_locator("iframe").frame_locator("iframe").locator(".vjs-tech").evaluate("video => video.paused")

            old = popup.evaluate("playTarget")
            popup.locator("#advance").click()
            page.wait_for_url("**=2")
            player.wait_for()
            failure = popup.evaluate("target => send('play', { target })", old)
            assert not failure["ok"]
            expect(popup.locator("#media-info")).to_contain_text("播放器加载中")
            player.evaluate("(video, src) => { video.src = src; }", source)
            popup.locator("#play").click()
            expect(popup.locator("#play")).to_have_text("暂停")
            assert player.evaluate("video => video.currentTime") > 0.08

            # Inject a rejected play() in the extension's isolated world so the browser edge case
            # is reproducible regardless of the test machine's autoplay settings.
            cdp = context.new_cdp_session(page)
            contexts = []
            cdp.on("Runtime.executionContextCreated", lambda event: contexts.append(event["context"]))
            cdp.send("Runtime.enable")
            tree = cdp.send("Page.getFrameTree")["frameTree"]
            frame_id = tree["childFrames"][0]["childFrames"][0]["frame"]["id"]
            world = next(item for item in contexts if "学习通之神" in item.get("name", "") and item["auxData"]["frameId"] == frame_id)
            popup.locator("#play").click()
            expect(popup.locator("#play")).to_have_text("播放")
            result = cdp.send("Runtime.evaluate", {"contextId": world["id"], "expression": """
                HTMLMediaElement.prototype.play = () =>
                    Promise.reject(new DOMException('Autoplay denied', 'NotAllowedError'));
            """})
            assert "exceptionDetails" not in result
            popup.locator("#play").click()
            expect(popup.locator("#feedback")).to_contain_text("Edge 要求先在课程网页点击")
            assert player.evaluate("video => video.paused")
            print("Edge: nested player, delayed source, auxiliary media, chapter change, autoplay rejection passed.")
        finally:
            context.close()


if __name__ == "__main__":
    run()
