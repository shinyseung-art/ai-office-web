#!/usr/bin/env python3
"""390px 모바일 레이아웃 + 실제 동작 확인 스크립트.

준비: 릴레이(127.0.0.1:8123)와 정적 서버(127.0.0.1:8124)를 먼저 띄운 뒤 실행한다.

    PLAYWRIGHT_BROWSERS_PATH=/workspace/.cache/ms-playwright \
    RELAY_SHARED_KEY=... SESSION_SECRET=... \
    python3 tests/responsive_check.py

검사 항목
1) 390x844 · 320x720 에서 가로 스크롤/요소 넘침 없음
2) 비서실 지시: 1회 질문 전송 → 25초 폴링으로 답변 표시
3) 채팅방: 자동 회의 4턴 토글 → 4턴 값으로 전송, 1턴 머리말 제거
4) 2턴 이후 중계문은 가운데 한 줄 배지
5) 3인 말풍선 색(나 노랑 / 피클AI 민트 / 메타 뮤즈 연보라)
6) 표시한 완료 항목은 /ack 로 acked=True
7) 세션 토큰은 sessionStorage 에만, localStorage 비어 있음
8) 401 이면 즉시 로그인 화면으로 전환
"""

from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

WEB_DIR = Path(__file__).resolve().parents[1]
RELAY = "http://127.0.0.1:8123"
STATIC = "http://127.0.0.1:8124"
SHOTS = WEB_DIR / "tests" / "screenshots"
SHOTS.mkdir(parents=True, exist_ok=True)

sys.path.insert(0, str(WEB_DIR.parent / "ai-office-relay"))
import main as relay_main  # noqa: E402

TOKEN = relay_main.make_session_token(
    "boss@example.com", os.environ["SESSION_SECRET"], 86400
)["token"]
SHARED_KEY = os.environ["RELAY_SHARED_KEY"]

CONFIG_JS = (
    "window.AI_OFFICE_CONFIG = {"
    ' GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com",'
    f' RELAY_BASE_URL: "{RELAY}"'
    " };"
)

results: list[tuple[bool, str]] = []


def check(ok: bool, label: str, extra: str = "") -> None:
    results.append((ok, label))
    mark = "PASS" if ok else "FAIL"
    print(f"[{mark}] {label}" + (f" — {extra}" if extra else ""))


def offline_api(method: str, path: str, body: dict | None = None):
    data = None
    headers = {"X-API-Key": SHARED_KEY, "Accept": "application/json"}
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(RELAY + path, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=20) as resp:
        return json.loads(resp.read().decode())


def wait_for(fn, timeout: float, interval: float = 1.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        value = fn()
        if value:
            return value
        time.sleep(interval)
    return None


def overflow(page) -> list[str]:
    return page.evaluate(
        """() => {
          const vw = document.documentElement.clientWidth;
          const bad = [];
          document.querySelectorAll('body *').forEach((node) => {
            if (!node.getClientRects().length) return;
            const style = getComputedStyle(node);
            if (style.visibility === 'hidden' || style.display === 'none') return;
            const rect = node.getBoundingClientRect();
            if (rect.width === 0 && rect.height === 0) return;
            if (rect.right > vw + 0.6 || rect.left < -0.6) {
              bad.push(node.tagName.toLowerCase() + '.' + (node.className || '') +
                       ' [' + Math.round(rect.left) + ',' + Math.round(rect.right) + ']');
            }
          });
          return bad.slice(0, 8);
        }"""
    )


def scroll_width(page) -> tuple[int, int]:
    return (
        page.evaluate("document.documentElement.scrollWidth"),
        page.evaluate("document.documentElement.clientWidth"),
    )


def main() -> int:
    with sync_playwright() as p:
        browser = p.chromium.launch()
        ctx = browser.new_context(
            viewport={"width": 390, "height": 844},
            device_scale_factor=2,
            is_mobile=True,
            has_touch=True,
        )
        page = ctx.new_page()
        console_errors: list[str] = []
        page.on(
            "console",
            lambda msg: console_errors.append(f"{msg.type}: {msg.text}")
            if msg.type in {"error"}
            else None,
        )
        page.on("pageerror", lambda err: console_errors.append(f"pageerror: {err}"))
        page.route(
            "**/config.js",
            lambda route: route.fulfill(
                status=200, content_type="application/javascript", body=CONFIG_JS
            ),
        )
        page.add_init_script(
            "sessionStorage.setItem('ai-office.session', %s);"
            % json.dumps(json.dumps({"token": TOKEN, "email": "boss@example.com"}))
        )
        page.goto(STATIC + "/index.html", wait_until="load")
        page.wait_for_selector("#main-screen:not([hidden])", timeout=15000)

        # 1) 390px 레이아웃
        sw, cw = scroll_width(page)
        check(sw <= cw, "390px 가로 스크롤 없음", f"scrollWidth={sw} clientWidth={cw}")
        bad = overflow(page)
        check(not bad, "390px 요소 넘침 없음", ", ".join(bad))
        check(
            page.inner_text("#user-email") == "boss@example.com",
            "로그인 사용자 표시",
            page.inner_text("#user-email"),
        )
        page.screenshot(path=str(SHOTS / "390-desk.png"), full_page=False)

        # 2) 비서실 지시 → 25초 폴링
        page.fill("#desk-input", "오늘 예방접종 예약 몇 건이야?")
        page.click('#desk-form button[type="submit"]')
        page.wait_for_selector(".desk-card", timeout=10000)
        check(phase := page.is_visible(".desk-card"), "지시 카드 표시")
        check(
            "답변 대기 중" in page.inner_text(".desk-status"),
            "보낸 직후 상태 = 답변 대기 중",
        )
        desk_item = offline_api("GET", "/api/muse-chat/pending?source=web")[0]
        offline_api(
            "POST",
            "/api/muse-chat/reply",
            {"id": desk_item["id"], "reply": "오늘 예방접종 예약은 7건입니다. 오후 3시에 2건 몰려 있습니다."},
        )
        started = time.time()
        ok = wait_for(
            lambda: page.is_visible(".desk-status.is-done"),
            timeout=32,
            interval=1.0,
        )
        elapsed = round(time.time() - started, 1)
        check(bool(ok), "25초 폴링으로 답변 자동 반영", f"{elapsed}s")
        page.screenshot(path=str(SHOTS / "390-desk-answered.png"))

        # 3) 채팅방 · 자동 회의 4턴
        page.click("#tab-room")
        page.wait_for_selector("#panel-room:not([hidden])")
        page.click('[data-mode="meeting"]')
        check(page.is_visible("#turn-pills"), "회의 켜면 4/6/8턴 알약 표시")
        check(
            page.inner_text("#turn-pills .turn-pill.is-active") == "4턴",
            "기본 4턴 선택",
        )
        check(
            "4턴" in page.inner_text("#room-hint"),
            "안내 문구가 턴 수에 맞게 바뀜",
            page.inner_text("#room-hint"),
        )
        page.click('[data-turns="6"]')
        check(
            "6턴" in page.inner_text("#room-hint") and "6턴" in page.get_attribute("#room-input", "placeholder"),
            "6턴 선택 시 안내·placeholder 갱신",
        )
        page.click('[data-turns="4"]')

        topic = "12월 병원 마케팅 회의"
        page.fill("#room-input", topic)
        page.click('#room-form button[type="submit"]')
        check(
            wait_for(lambda: page.locator(".msg--me").count() >= 2, timeout=10) is not None,
            "채팅방에 내 말풍선 추가",
        )
        sent = offline_api("GET", "/api/muse-chat/feed?status=pending")
        turn1 = [i for i in sent["items"] if i.get("meeting_id")][0]
        row = '.msg--me[data-id="%s"]' % turn1["id"]
        page.wait_for_selector(row + " .bubble", timeout=10000)
        check(
            page.inner_text(row + " .bubble") == topic,
            "내 말풍선은 주제 원문만(머리말 제거)",
            page.inner_text(row + " .bubble"),
        )
        check(
            "회의 1/4" in page.inner_text(row + " .msg-badge"),
            "1턴 메시지에 회의 n/N 배지",
            page.inner_text(row + " .msg-badge"),
        )
        check(
            "[자동 회의" not in page.inner_text("#room-list"),
            "화면에 [자동 회의 n/m] 머리말이 남지 않음",
        )
        user_bg = page.evaluate(
            "getComputedStyle(document.querySelector('%s .bubble')).backgroundColor"
            % row.replace('"', '\\"')
        )
        check(user_bg == "rgb(254, 229, 0)", "나 말풍선 색 #FEE500", user_bg)
        check(
            bool(turn1.get("meeting_id")) and turn1.get("max_turns") == 4,
            "meeting_turns=4 로 전송됨",
            str((turn1.get("max_turns"), turn1.get("source"))),
        )
        sw, cw = scroll_width(page)
        check(sw <= cw and not overflow(page), "390px 채팅방 넘침 없음", f"{sw}/{cw}")
        page.screenshot(path=str(SHOTS / "390-room-1.png"))

        # 4) 1턴(뮤즈) 답변 → 2턴 중계 배지 + 28초 폴링
        offline_api(
            "POST",
            "/api/muse-chat/reply",
            {"id": turn1["id"], "reply": "1턴(뮤즈): 진료 후 리뷰 요청을 문자로 보내는 캠페인부터 시작하죠."},
        )
        started = time.time()
        ok = wait_for(
            lambda: page.locator(".relay-badge").count() > 0,
            timeout=35,
            interval=1.0,
        )
        elapsed = round(time.time() - started, 1)
        badge = page.inner_text(".relay-badge") if ok else ""
        check(bool(ok), "28초 동기화로 다음 턴 배지 등장", f"{elapsed}s")
        check(
            badge.strip() == "🤝 회의 2/4 · 피클AI에게 전달 중",
            "2턴 이후 중계문은 한 줄 배지",
            badge.strip(),
        )
        muse_bg = page.evaluate(
            "getComputedStyle(document.querySelector('.msg--muse .bubble')).backgroundColor"
        )
        check(muse_bg == "rgb(233, 227, 251)", "메타 뮤즈 말풍선 색(연보라)", muse_bg)
        check(
            page.locator(".relay-badge").evaluate(
                "(node) => getComputedStyle(node).textAlign"
            )
            == "center",
            "배지는 가운데 정렬",
        )
        page.screenshot(path=str(SHOTS / "390-room-2.png"))

        # 5) 2턴(피클) 답변 → 피클 말풍선 민트 + ack 확인
        pending = offline_api("GET", "/api/muse-chat/pending?source=pickle")
        offline_api(
            "POST",
            "/api/muse-chat/reply",
            {"id": pending[0]["id"], "reply": "2턴(피클): 문자 발송은 자동화로 붙이고, 응답률은 일주일 뒤에 봅니다."},
        )
        page.click("#tab-desk")
        page.click("#tab-room")
        page.wait_for_selector(".msg--pickle .bubble", timeout=15000)
        pickle_bg = page.evaluate(
            "getComputedStyle(document.querySelector('.msg--pickle .bubble')).backgroundColor"
        )
        check(pickle_bg == "rgb(217, 245, 234)", "피클AI 말풍선 색(민트)", pickle_bg)
        check(
            page.locator(".relay-badge").last.inner_text().strip()
            == "🤝 회의 3/4 · 메타 뮤즈에게 전달 중",
            "3턴 배지 문구",
            page.locator(".relay-badge").last.inner_text().strip(),
        )
        time.sleep(1.5)
        feed = offline_api("GET", "/api/muse-chat/feed?limit=20")["items"]
        replied = [i for i in feed if i["status"] == "done"]
        check(
            bool(replied) and all(i["acked"] for i in replied),
            "화면에 띄운 완료 항목은 acked=True",
            f"{sum(1 for i in replied if i['acked'])}/{len(replied)}",
        )
        page.screenshot(path=str(SHOTS / "390-room-3.png"))

        # 6) 정리 · 되돌리기(화면 상태에서만)
        before = page.locator(".msg").count()
        page.click(".msg--pickle .tidy-btn")
        after = page.locator(".msg").count()
        check(after == before - 1, "정리: 말풍선이 화면에서만 숨겨짐", f"{before}→{after}")
        check(page.is_visible("#restore-btn"), "되돌리기 버튼 노출")
        feed_after = offline_api("GET", "/api/muse-chat/feed?limit=20")["items"]
        check(
            len([i for i in feed_after if i["reply"]]) == len([i for i in feed if i["reply"]]),
            "정리는 서버 상태를 바꾸지 않음",
        )
        page.click("#restore-btn")
        check(page.locator(".msg").count() == before, "되돌리기로 복원", str(page.locator(".msg").count()))

        # 7) 에이전트 4인 사용량 바
        page.wait_for_selector(".usage-card", timeout=10000)
        check(page.locator(".usage-card").count() == 4, "사용량 바 4인 카드", str(page.locator(".usage-card").count()))
        usage_text = page.inner_text("#usage-bar")
        check(
            all(name in usage_text for name in ("피클AI", "메타 뮤즈", "클로드", "챗지피티")),
            "사용량 바에 4인 이름",
            " / ".join(usage_text.split("\n")),
        )
        check(
            "토큰" in usage_text and "회" in usage_text,
            "사용량 카드에 호출 수·토큰",
        )

        # 8) 클로드 대상 지시 → 수동 답변 UI → 말풍선 색
        page.click("#tab-desk")
        page.click('[data-target="claude"]')
        page.fill("#desk-input", "클로드에게: 논문 심사 체크리스트 정리해 줘")
        page.click('#desk-form button[type="submit"]')
        page.wait_for_selector(".desk-target--claude", timeout=10000)
        check(
            page.locator(".desk-target--claude").first.inner_text() == "클로드",
            "클로드 대상 지시 카드",
        )
        claude_pending = offline_api("GET", "/api/muse-chat/pending?source=claude")
        check(bool(claude_pending), "릴레이에 클로드 큐 항목 생성", str(len(claude_pending)))
        claude_id = claude_pending[0]["id"]

        page.click("#tab-room")
        page.click('[data-filter="claude"]')
        page.wait_for_selector('.manual-reply[data-id="%s"]' % claude_id, timeout=10000)
        check(True, "클로드 대기 항목에 수동 답변 입력창")
        page.fill(
            '.manual-reply[data-id="%s"] textarea' % claude_id,
            "클로드 답변: 심사 자료는 1) 논문 요약 2) 발표 슬라이드 3) 예상 질문 순으로 준비하면 됩니다.",
        )
        page.click('.manual-reply[data-id="%s"] button[type="submit"]' % claude_id)
        page.wait_for_selector(".msg--claude .bubble", timeout=15000)
        check(True, "수동 답변이 클로드 말풍선으로 표시")
        claude_bg = page.evaluate(
            "getComputedStyle(document.querySelector('.msg--claude .bubble')).backgroundColor"
        )
        check(claude_bg == "rgb(248, 228, 216)", "클로드 말풍선 색(테라코타)", claude_bg)
        check(
            page.locator('.manual-reply[data-id="%s"]' % claude_id).count() == 0,
            "답변 후 대기 입력창 사라짐",
        )

        # 9) 이전 대화 검색·필터
        page.click('[data-filter="all"]')
        total_rows = page.locator(".msg").count()
        page.fill("#room-search", "체크리스트")
        page.wait_for_timeout(200)
        searched = page.locator(".msg").count()
        check(searched < total_rows, "검색 시 말풍선 줄어듦", f"{total_rows}→{searched}")
        check(
            page.locator('.msg--claude .bubble').count() == 1,
            "검색 결과에 클로드 답변 포함",
        )
        check(page.is_visible("#search-clear"), "검색어 지우기 버튼 노출")
        page.click("#search-clear")
        page.wait_for_timeout(200)
        check(page.locator(".msg").count() == total_rows, "검색 지우면 모두 복원")
        page.click('[data-filter="meeting"]')
        page.wait_for_timeout(200)
        check(
            page.locator(".relay-badge").count() > 0 and page.locator(".manual-reply").count() == 0,
            "회의 필터는 회의 항목만 표시",
            str(page.locator(".msg").count()),
        )
        page.click('[data-filter="all"]')
        page.screenshot(path=str(SHOTS / "390-room-agents.png"))

        # 10) 저장 위치
        storage = page.evaluate(
            "() => ({session: Object.keys(sessionStorage), local: Object.keys(localStorage)})"
        )
        check(
            "ai-office.session" in storage["session"] and storage["local"] == [],
            "토큰은 sessionStorage 에만",
            str(storage),
        )
        check(not console_errors, "콘솔 오류 없음", "; ".join(console_errors[:3]))

        # 11) 320px 확인
        page.set_viewport_size({"width": 320, "height": 720})
        page.wait_for_timeout(300)
        sw, cw = scroll_width(page)
        check(sw <= cw and not overflow(page), "320px 에서도 넘침 없음", f"{sw}/{cw}")
        page.screenshot(path=str(SHOTS / "320-room.png"))
        page.set_viewport_size({"width": 390, "height": 844})

        # 12) 401 → 즉시 로그인 화면
        bad_ctx = browser.new_context(viewport={"width": 390, "height": 844})
        bad_page = bad_ctx.new_page()
        bad_page.route(
            "**/config.js",
            lambda route: route.fulfill(
                status=200, content_type="application/javascript", body=CONFIG_JS
            ),
        )
        bad_page.add_init_script(
            "sessionStorage.setItem('ai-office.session', %s);"
            % json.dumps(json.dumps({"token": "forged.token", "email": "boss@example.com"}))
        )
        bad_page.route("https://accounts.google.com/**", lambda route: route.abort())
        bad_page.goto(STATIC + "/index.html", wait_until="load")
        try:
            bad_page.wait_for_selector("#login-screen:not([hidden])", timeout=10000)
            check(True, "401 이면 로그인 화면으로 전환")
        except Exception:  # noqa: BLE001
            check(False, "401 이면 로그인 화면으로 전환")
        check(
            bad_page.evaluate("sessionStorage.getItem('ai-office.session')") is None,
            "401 후 세션 토큰 즉시 삭제",
        )
        bad_page.screenshot(path=str(SHOTS / "390-login.png"))
        bad_ctx.close()
        ctx.close()
        browser.close()

    failed = [label for ok, label in results if not ok]
    print("\n결과: %d/%d 통과" % (len(results) - len(failed), len(results)))
    if failed:
        print("실패:")
        for label in failed:
            print(" -", label)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
