"""本物の新UI（x_web.py）に返す、作り物のサーバーの応答を作る。

誰をブロックしているか、何が押されたかは MockX（mock_x.py）が持つので、模擬ページ用のテストをそのまま動かせる。
項目の名前は、X が公開しているプログラムにある定義に合わせている。画面に要るものだけを返し、残りは
probes/fill_response_entry.ts が null で埋める。
"""
import json
import re
from collections.abc import Callable
from dataclasses import dataclass
from urllib.parse import parse_qs, urlparse

from mock_x import BLOCKED_REPLY, LOCKED_PATH, MockUser, MockX

type Json = None | bool | int | float | str | list[Json] | dict[str, Json]
type JsonObject = dict[str, Json]

VIEWER_ID = "900000000001"
CREATED_AT_MS = 1_797_000_000_000
# ログインしているとみなされるための Cookie。中身はどれもダミー
LOGIN_COOKIES = {"twid": f"u%3D{VIEWER_ID}", "ct0": "dummy", "gt": "1"}

# 新UIは、表示できない理由を受け取って自分で文言を作る。模擬ページと同じ文言のものは、理由で返す
UNAVAILABLE_REASONS = {
    "凍結されたアカウントによるポストです。": "Suspended",
    "非公開アカウントによるポストです。": "Protected",
    "このポストはXルールに違反しています。": "Bounced",
    BLOCKED_REPLY: "Blocked",
}


@dataclass(frozen=True)
class ApiRequest:
    url: str
    body: str
    page_url: str


@dataclass(frozen=True)
class ApiResponse:
    body: Json
    status: int = 200


# 実際の X がアクセスを制限しているときの応答
RATE_LIMITED = ApiResponse({"errors": [{"code": 88, "message": "Rate limit exceeded"}]}, 429)
# ログアウトされているときと、アカウントがロックされているときの応答。ロックでは、X が bounce_location へ移る
LOGGED_OUT = ApiResponse({"errors": [{"code": 32, "message": "Could not authenticate you."}]}, 401)
LOCKED = ApiResponse({"errors": [{"code": 326, "message": "To protect our users from spam and other malicious activity, "
                                  "this account is temporarily locked.", "bounce_location": LOCKED_PATH}]}, 403)
# 利用状況の送信やフォローなど、用意していない操作への応答。X の画面には失敗した旨が出るだけで済む
NOT_SUPPORTED = ApiResponse({}, 404)


# ---------------- ユーザーとポスト ----------------

def user_number(user: MockUser) -> str:
    """ユーザーの番号。MockUser は持っていないので、ポストの番号から決める"""
    return f"7{user.status_id}"


def user_node(user: MockUser) -> JsonObject:
    number = user_number(user)
    return {
        "__typename": "User",
        "id": f"User:{number}",
        "rest_id": number,
        "core": {"name": user.name, "screen_name": user.handle},
        "avatar": {"image_url": "https://pbs.twimg.com/avatar.png"},
        "profile_image_shape": "Circle",
        "relationship_perspectives": {"blocking": user.blocked, "following": user.following, "blocked_by": False, "muting": False},
        "relationship_counts": {"followers": 10, "following": 10},
        "privacy": {"protected": False, "suspended": False},
        "verification": {"is_blue_verified": True},
        "tweet_counts": {"tweets": 1, "media_tweets": 0},
        "can_view_expanded_profile": True,
    }


def edit_control(user: MockUser) -> JsonObject:
    versions: JsonObject = {"editable_until_msecs": "1", "is_edit_eligible": False, "edits_remaining": "4"}
    if not user.edited:
        return {"__typename": "EditControlInitial", "edit_tweet_ids": [user.status_id], **versions}
    first = f"{user.status_id}0"
    return {"__typename": "EditControlEdit", "initial_tweet_id": first,
            "edit_control_initial": {"edit_tweet_ids": [first, user.status_id], **versions}}


def post_node(user: MockUser, reply_to: MockUser | None) -> JsonObject:
    number = user_number(user)
    node: JsonObject = {
        "__typename": "Tweet",
        "id": f"Tweet:{user.status_id}",
        "rest_id": user.status_id,
        "core": {"user_results": {"id": f"UserResults:{number}", "rest_id": number, "result": user_node(user)}},
        "details": {"full_text": user.text, "created_at_ms": CREATED_AT_MS, "display_text_range": [0, len(user.text)]},
        "counts": {"reply_count": 1, "retweet_count": 2, "favorite_count": 3, "quote_count": 0, "bookmark_count": 0},
        "views": {"count": "1234", "state": "EnabledWithCount"},
        "edit_control": edit_control(user),
        "legacy": {"possibly_sensitive": False},
        "perspective": {"favorited": False, "retweeted": False, "bookmarked": False},
        "is_translatable": False,
    }
    if reply_to is None:
        return node
    return {**node, "reply_to_results": {"id": f"TweetResults:{reply_to.status_id}", "rest_id": reply_to.status_id}}


def text_notice(text: str) -> JsonObject:
    """ポストの代わりに出る、サーバーが決めた文言"""
    return {"__typename": "TweetTombstone",
            "tombstone": {"__typename": "TextTombstone", "text": {"text": text, "rtl": False, "entities": []}}}


def unavailable_notice(text: str) -> JsonObject:
    """表示できないポスト"""
    reason = UNAVAILABLE_REASONS.get(text)
    return {"__typename": "TweetUnavailable", "unavailable_reason": reason} if reason else text_notice(text)


# 削除されたポスト
NO_POST: JsonObject = {"id": "TweetResults:none"}


def post_results(user: MockUser, focal: bool, reply_to: MockUser | None = None) -> JsonObject:
    results: JsonObject = {"id": f"TweetResults:{user.status_id}", "rest_id": user.status_id}
    if user.unavailable:
        return NO_POST
    if user.tombstone:
        return {**results, "result": unavailable_notice(user.tombstone)}
    if user.blocked and not focal:
        return {**results, "result": text_notice(BLOCKED_REPLY)}
    return {**results, "result": post_node(user, reply_to)}


# ---------------- 一覧 ----------------

def timeline_item(user: MockUser, focal: bool = False, reply_to: MockUser | None = None) -> JsonObject:
    return {
        "__typename": "TimelineTimelineItem",
        "content": {
            "__typename": "TimelineTweet",
            "__isTimelineItemContent": "TimelineTweet",
            "display_type": "Tweet",
            "tweet_results": post_results(user, focal, reply_to),
            "has_moderated_replies": False,
        },
    }


def conversation(user: MockUser, reply_to: MockUser) -> tuple[str, JsonObject]:
    """本体のポストの下に並ぶ、1人分の返信"""
    entry_id = f"conversationthread-{user.status_id}"
    return entry_id, {
        "__typename": "TimelineTimelineModule",
        "display_type": "VerticalConversation",
        "items": [{"entry_id": f"{entry_id}-tweet-{user.status_id}", "item": timeline_item(user, reply_to=reply_to)}],
    }


def timeline(entries: list[tuple[str, JsonObject]]) -> JsonObject:
    return {
        "id": "Timeline:1",
        "instructions": [{
            "__typename": "TimelineAddEntries",
            "entries": [{"entry_id": entry_id, "sort_index": str(9000 - i), "content": content}
                        for i, (entry_id, content) in enumerate(entries)],
        }],
        "response_objects": {"feedback_actions": [], "immediate_reactions": []},
    }


def posts_timeline(users: list[MockUser], variables: JsonObject) -> JsonObject:
    """ポストの一覧。1回で全部返すので、続きを求められたら空にする。ブロックした人のポストは X も返さない"""
    shown = [] if variables.get("cursor") else [user for user in users if not user.blocked]
    return timeline([(f"tweet-{user.status_id}", timeline_item(user)) for user in shown])


# ---------------- 画面ごとの問い合わせ（GraphQL） ----------------

def viewer(_mock: MockX, _variables: JsonObject) -> JsonObject:
    me: JsonObject = {
        "__typename": "User", "id": f"User:{VIEWER_ID}", "rest_id": VIEWER_ID,
        "core": {"name": "自分", "screen_name": "me_viewer"},
        "avatar": {"image_url": "https://pbs.twimg.com/me.png"},
        "privacy": {"protected": False, "suspended": False},
        "relationship_counts": {"followers": 1, "following": 1},
        "verification": {"is_blue_verified": False},
        "has_graduated_access": True,
    }
    return {"viewer": {"id": "Viewer:1", "is_tfe_restricted_session": False, "claims": [],
                       "user_results": {"id": f"UserResults:{VIEWER_ID}", "result": me}}}


def post_detail(mock: MockX, variables: JsonObject) -> JsonObject:
    """ポストのページ。返信先のポスト、本体、他の人の返信の順に並べる"""
    focal = mock.find_post(str(variables["focalTweetId"]))
    if focal is None or focal.unavailable:
        return {"tweet_result_by_rest_id": NO_POST}
    parents, replies = [] if focal is mock.root else [mock.root], mock.thread_of(focal)
    # 並び順を「関連性が高い」から変えると、返信の並びが変わる
    sorted_replies = replies if variables.get("rankingMode") in (None, "Relevance") else replies[::-1]
    entries = [
        *((f"tweet-{user.status_id}", timeline_item(user)) for user in parents),
        (f"tweet-{focal.status_id}", timeline_item(focal, focal=True, reply_to=parents[0] if parents else None)),
        *(conversation(user, reply_to=focal) for user in sorted_replies),
    ]
    return {"tweet_result_by_rest_id": post_results(focal, focal=True),
            "threaded_conversation_with_injections_v2": timeline(entries)}


def post_by_id(mock: MockX, variables: JsonObject) -> JsonObject:
    status_id = next((variables[name] for name in ("restId", "rest_id", "tweetId", "id") if name in variables), None)
    post = mock.find_post(str(status_id))
    results = post_results(post, focal=True) if post else NO_POST
    return {"tweet_result_by_rest_id": results, "tweet_result_by_id": results}


# 存在しないユーザー
NO_USER: JsonObject = {"user_result_by_screen_name": {"id": "UserResults:none"}}


def find_user(mock: MockX, variables: JsonObject) -> MockUser | None:
    handle = str(variables["screenName"]).lower()
    return next((user for user in mock.everyone if user.handle.lower() == handle), None)


def profile(mock: MockX, variables: JsonObject) -> JsonObject:
    user = find_user(mock, variables)
    if user is None:
        return NO_USER
    number = user_number(user)
    return {"user_result_by_screen_name": {"id": f"UserResults:{number}", "rest_id": number, "result": user_node(user)}}


def profile_posts(mock: MockX, variables: JsonObject) -> JsonObject:
    user = find_user(mock, variables)
    if user is None:
        return NO_USER
    number = user_number(user)
    owner: JsonObject = {"__typename": "User", "id": f"User:{number}", "profile_user_originals_timeline": {
        "id": "ProfileTimeline:1", "timeline": posts_timeline([user], variables)}}
    return {"user_result_by_screen_name": {"id": f"UserResults:{number}", "result": owner}}


def home(mock: MockX, variables: JsonObject) -> JsonObject:
    posts = posts_timeline(mock.listed_users(), variables)
    return {"home": {"id": "Timeline:home", "home_timeline_urt": posts, "home_latest_timeline_urt": posts}}


QUERIES: dict[str, Callable[[MockX, JsonObject], JsonObject]] = {
    "viewerQuery": viewer,
    "TweetDetail": post_detail,
    "TweetResultByRestId": post_by_id,
    "reportUserActionsTweetQuery": post_by_id,
    "UserByScreenName": profile,
    "UserOriginalsTimeline": profile_posts,
    "HomeTimeline": home,
    "HomeLatestTimelineQuery": home,
}
# ページの読み込みエラーを再現するときに失敗させる問い合わせ
POST_QUERIES = ("TweetDetail", "TweetResultByRestId")


def query_name(url: str) -> str | None:
    found = re.search(r"/graphql/[\w-]+/(\w+)$", urlparse(url).path)
    return found[1] if found else None


def is_post_query(url: str) -> bool:
    return query_name(url) in POST_QUERIES


def parse_variables(request: ApiRequest) -> JsonObject:
    in_url = parse_qs(urlparse(request.url).query).get("variables")
    if in_url:
        return json.loads(in_url[0])
    variables: JsonObject | str = json.loads(request.body or "{}").get("variables", {})
    return json.loads(variables) if isinstance(variables, str) else variables


def answer_query(mock: MockX, name: str, request: ApiRequest) -> ApiResponse:
    if mock.page_load == "error" and name in POST_QUERIES:
        return RATE_LIMITED
    variables = parse_variables(request)
    if name == "TweetDetail" and f"/status/{variables['focalTweetId']}" not in request.page_url:
        # 開いていないポストの内容を、開く準備として先に読み込んだ
        mock.record({"type": "preload"})
    query = QUERIES.get(name)
    return ApiResponse({
        # 右側の列など、確認に関係のない部分は空にする
        "data": query(mock, variables) if query else {},
        "variables": variables,
        "holdUntil": mock.rebuild if name == "TweetDetail" else None,
    })


# ---------------- 報告画面 ----------------
# 次に何を表示するかをサーバーが指示する。flow_token に対象のポストの番号を入れて、続きの要求で対象が分かるようにする

def label(text: str) -> JsonObject:
    return {"text": text, "entities": []}


def next_step(token: str, step: JsonObject) -> ApiResponse:
    return ApiResponse({"flow_token": token, "status": "success",
                        "subtasks": [{"subtask_back_navigation": "cancel_flow", **step}]})


def choose_reason(mock: MockX, user: MockUser) -> ApiResponse:
    choices: list[Json] = [
        {"id": reason, "text": label(title), "subtext": label(details)}
        for reason in mock.reasons for title, _, details in [reason.partition(" ")]
    ]
    return next_step(user.status_id, {"subtask_id": "ReportReason", "choice_selection": {
        "primary_text": label("どのような問題がありますか？"),
        "selection_type": "single_select",
        "choices": choices,
        "next_link": {"link_type": "task", "link_id": "next_link", "label": "次へ"},
    }})


def finish_report(user: MockUser) -> ApiResponse:
    def action(name: str, text: str) -> JsonObject:
        url = f"https://x.com/i/safety/report_story_complete?action={name}" \
              f"&reported_user_id={user_number(user)}&reported_screen_name={user.handle}"
        return {"value_type": "action", "value_identifier": name, "primary_text": label(text),
                "value_data": {"action_data": {"link": {"link_type": "deep_link", "link_id": name, "url": url}}}}

    return next_step(user.status_id, {"subtask_id": "ReportDone", "settings_list": {
        "primary_text": label("ご報告ありがとうございます"),
        "secondary_text": label("報告の内容を確認します。"),
        "settings": [action("mute", f"@{user.handle}さんをミュート"), action("block", f"@{user.handle}さんをブロック")],
        "next_link": {"link_type": "task", "link_id": "done_link", "label": "完了"},
    }})


def report_flow(mock: MockX, request: ApiRequest) -> ApiResponse:
    body = json.loads(request.body)
    if "input_flow_data" in body:
        target: dict[str, str] = json.loads(body["input_flow_data"]["requested_variant"])
        reported = mock.find_post(target.get("reported_tweet_id", ""))
        if reported is None:
            # プロフィールからの報告など、ポスト以外が対象のものは用意していない
            return NOT_SUPPORTED
        if mock.open_limits > 0:
            mock.record({"type": "openLimited", "user": reported.handle})
            return RATE_LIMITED
        return choose_reason(mock, reported)

    user = mock.find_post(body["flow_token"])
    if user is None:
        return NOT_SUPPORTED
    chosen: list[str] = [choice for step in body["subtask_inputs"]
                         for choice in step.get("choice_selection", {}).get("selected_choices", [])]
    if not chosen:
        mock.record({"type": "reportClosed", "user": user.handle})
        return ApiResponse({"flow_token": user.status_id, "status": "success", "subtasks": []})
    if mock.rate_limits > 0:
        mock.record({"type": "rateLimited", "user": user.handle})
        return RATE_LIMITED
    if not chosen[0].startswith("スパム"):
        # スパム以外は、続けて別の質問が出る
        mock.record({"type": "reportStuck", "user": user.handle, "reason": chosen[0]})
        return choose_reason(mock, user)
    mock.record({"type": "report", "user": user.handle, "reason": chosen[0]})
    return finish_report(user)


# ---------------- 受け付け ----------------

def change_block(mock: MockX, request: ApiRequest, blocked: bool) -> ApiResponse:
    number = parse_qs(request.body)["user_id"][0]
    user = next(user for user in mock.everyone if user_number(user) == number)
    if mock.block_limits > 0:
        mock.record({"type": "blockLimited", "user": user.handle, "blocked": blocked})
        return RATE_LIMITED
    mock.record({"type": "block", "user": user.handle, "blocked": blocked})
    return ApiResponse({"id_str": number, "screen_name": user.handle, "blocking": blocked})


def respond(mock: MockX, request: ApiRequest) -> ApiResponse:
    if mock.account != "ok":
        return LOGGED_OUT if mock.account == "loggedOut" else LOCKED
    query = query_name(request.url)
    if query:
        return answer_query(mock, query, request)
    path = urlparse(request.url).path
    if path.endswith("/report/flow.json"):
        return report_flow(mock, request)
    if path.endswith("/blocks/create.json"):
        return change_block(mock, request, blocked=True)
    if path.endswith("/blocks/destroy.json"):
        return change_block(mock, request, blocked=False)
    return NOT_SUPPORTED
