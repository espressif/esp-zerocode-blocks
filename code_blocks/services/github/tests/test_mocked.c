/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include <stdio.h>
#include <string.h>

#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "zc_http_mock.h"
#include "zc_svc_github.h"
#include "zc_test.h"

/* What GitHub answered for espressif/esp-idf on 2026-12-21 (fixtures/), cut
 * down to the values read. GitHub repeats each count under a second name; the
 * copies differ here, so a value read from the wrong one is seen. */
#define COUNTS "\"stargazers_count\":19799,\"watchers_count\":1,\"forks_count\":8685,\"forks\":2," \
               "\"open_issues_count\":1988,\"open_issues\":3,\"created_at\":\"2016-08-17T10:40:35Z\"," \
               "\"updated_at\":\"2026-12-21T18:05:11Z\",\"pushed_at\":\"2026-12-21T17:00:34Z\""
#define REPO "{\"full_name\":\"espressif/esp-idf\"," COUNTS "}"
#define RELEASE_VALUES "\"tag_name\":\"v6.1.1\",\"name\":\"ESP-IDF Release v6.1.1\",\"draft\":false,\"prerelease\":false," \
                       "\"created_at\":\"2026-11-13T02:55:45Z\",\"published_at\":\"2026-11-16T09:06:51Z\""
#define RELEASE "{" RELEASE_VALUES "}"

/* 60 requests an hour: two requests start at least this far apart. */
#define SPACING_MS 60000
/* The mock notes a request's start a moment after net_client does. */
#define SPACING_SLACK_MS 50

static SemaphoreHandle_t s_answered;
static int s_times;
static esp_err_t s_err;
static zc_svc_github_repo_t s_repo;
static zc_svc_github_latest_release_t s_release;

static void on_repo(esp_err_t err, const zc_svc_github_repo_t *r, void *ctx)
{
    s_times++;
    s_err = err;
    if (r) s_repo = *r;
    xSemaphoreGive(s_answered);
}

static void on_release(esp_err_t err, const zc_svc_github_latest_release_t *r, void *ctx)
{
    s_times++;
    s_err = err;
    if (r) s_release = *r;
    xSemaphoreGive(s_answered);
}

static void start(void)
{
    if (!s_answered) s_answered = xSemaphoreCreateCounting(4, 0);
    s_times = 0;
    memset(&s_repo, 0, sizeof(s_repo));
    memset(&s_release, 0, sizeof(s_release));
}

static void answered_once(void)
{
    TEST_ASSERT_TRUE_MESSAGE(xSemaphoreTake(s_answered, pdMS_TO_TICKS(SPACING_MS + 15000)), "no outcome in 75 s");
    TEST_ASSERT_EQUAL(1, s_times);
}

static void ask_repo(const char *owner, const char *repo)
{
    start();
    TEST_ESP_OK(zc_svc_github_repo(owner, repo, on_repo, NULL));
    answered_once();
}

static void ask_release(void)
{
    start();
    TEST_ESP_OK(zc_svc_github_latest_release("espressif", "esp-idf", on_release, NULL));
    answered_once();
}

static int counts_read(void)
{
    return s_repo.has_stars + s_repo.has_forks + s_repo.has_open_issues + s_repo.has_pushed_at;
}

static void is_the_repository(void)
{
    TEST_ESP_OK(s_err);
    TEST_ASSERT_EQUAL(200, s_repo.http_status);
    TEST_ASSERT_EQUAL(4, counts_read());
    TEST_ASSERT_EQUAL_UINT32(19799, s_repo.stars);
    TEST_ASSERT_EQUAL_UINT32(8685, s_repo.forks);
    TEST_ASSERT_EQUAL_UINT32(1988, s_repo.open_issues);
    TEST_ASSERT_EQUAL_STRING("2026-12-21T17:00:34Z", s_repo.pushed_at);
}

static void is_the_release(void)
{
    TEST_ESP_OK(s_err);
    TEST_ASSERT_EQUAL(200, s_release.http_status);
    TEST_ASSERT_TRUE(s_release.has_tag && s_release.has_name && s_release.has_published_at && s_release.has_prerelease);
    TEST_ASSERT_EQUAL_STRING("v6.1.1", s_release.tag);
    TEST_ASSERT_EQUAL_STRING("ESP-IDF Release v6.1.1", s_release.name);
    TEST_ASSERT_EQUAL_STRING("2026-11-16T09:06:51Z", s_release.published_at);
    TEST_ASSERT_FALSE(s_release.prerelease);
}

/* `size` bytes of JSON string, for an answer of a chosen length. */
static const char *filler(size_t size)
{
    static char text[10001];
    TEST_ASSERT_LESS_THAN(sizeof(text), size);
    memset(text, 'x', size);
    text[size] = 0;
    return text;
}

TEST_CASE("the request names the repository and the API version, and the counts are read", "[github]")
{
    static const zc_http_mock_answer_t script[] = { { .status = 200, .body = REPO } };
    zc_http_mock_script(script, 1);
    ask_repo("espressif", "esp-idf");
    is_the_repository();
    TEST_ASSERT_EQUAL(1, zc_http_mock_requests());
    TEST_ASSERT_EQUAL_STRING("https://api.github.com/repos/espressif/esp-idf", zc_http_mock_url(0));
    TEST_ASSERT_EQUAL_STRING("application/vnd.github+json", zc_http_mock_header("Accept"));
    TEST_ASSERT_EQUAL_STRING("2022-11-28", zc_http_mock_header("X-GitHub-Api-Version"));
    TEST_ASSERT_NULL(zc_http_mock_header("Authorization"));
}

TEST_CASE("the release is read from its own path, a minute after the counts", "[github]")
{
    static const zc_http_mock_answer_t script[] = { { .status = 200, .body = REPO }, { .status = 200, .body = RELEASE } };
    zc_http_mock_script(script, 2);
    ask_repo("espressif", "esp-idf");
    ask_release();
    is_the_release();
    TEST_ASSERT_EQUAL(2, zc_http_mock_requests());
    TEST_ASSERT_EQUAL_STRING("https://api.github.com/repos/espressif/esp-idf/releases/latest", zc_http_mock_url(1));
    int apart_ms = (int)((zc_http_mock_started_us(1) - zc_http_mock_started_us(0)) / 1000);
    TEST_ASSERT_GREATER_OR_EQUAL(SPACING_MS - SPACING_SLACK_MS, apart_ms);
}

TEST_CASE("a name that would change the path is refused, and any other is escaped", "[github]")
{
    static const zc_http_mock_answer_t script[] = { { .status = 200, .body = REPO } };
    zc_http_mock_script(script, 1);
    start();
    static const char *const OTHER_PATH[] = { "", ".", ".." };
    for (size_t i = 0; i < sizeof(OTHER_PATH) / sizeof(OTHER_PATH[0]); i++) {
        TEST_ASSERT_EQUAL(ESP_ERR_INVALID_ARG, zc_svc_github_repo(OTHER_PATH[i], "esp-idf", on_repo, NULL));
        TEST_ASSERT_EQUAL(ESP_ERR_INVALID_ARG, zc_svc_github_repo("espressif", OTHER_PATH[i], on_repo, NULL));
        TEST_ASSERT_EQUAL(ESP_ERR_INVALID_ARG, zc_svc_github_latest_release("espressif", OTHER_PATH[i], on_release, NULL));
    }
    TEST_ASSERT_EQUAL(ESP_ERR_INVALID_ARG, zc_svc_github_repo(NULL, "esp-idf", on_repo, NULL));
    TEST_ASSERT_EQUAL(ESP_ERR_INVALID_ARG, zc_svc_github_repo("espressif", NULL, on_repo, NULL));

    /* GitHub's own limits: 39 characters of owner, 100 of repository. */
    char owner[41], repo[102];
    memset(owner, 'o', 40);
    owner[40] = 0;
    memset(repo, 'r', 101);
    repo[101] = 0;
    TEST_ASSERT_EQUAL(ESP_ERR_INVALID_SIZE, zc_svc_github_repo(owner, "esp-idf", on_repo, NULL));
    TEST_ASSERT_EQUAL(ESP_ERR_INVALID_SIZE, zc_svc_github_repo("espressif", repo, on_repo, NULL));

    /* Refused before anything was queued: no request, no callback. */
    TEST_ASSERT_FALSE(xSemaphoreTake(s_answered, pdMS_TO_TICKS(3000)));
    TEST_ASSERT_EQUAL(0, s_times);
    TEST_ASSERT_EQUAL(0, zc_http_mock_requests());

    owner[39] = 0;
    ask_repo(owner, "esp idf/../x?y#z");
    is_the_repository();
    TEST_ASSERT_EQUAL_STRING("https://api.github.com/repos/ooooooooooooooooooooooooooooooooooooooo/esp%20idf%2F..%2Fx%3Fy%23z",
                             zc_http_mock_url(0));
}

TEST_CASE("the counts are read six kilobytes into the answer", "[github]")
{
    static char body[7000];
    snprintf(body, sizeof(body), "{\"description\":\"%s\"," COUNTS "}", filler(6000));
    const zc_http_mock_answer_t script[] = { { .status = 200, .body = body } };
    zc_http_mock_script(script, 1);
    ask_repo("espressif", "esp-idf");
    is_the_repository();
}

TEST_CASE("the answer of a fork is cut inside its parent, and the counts before it are read", "[github]")
{
    /* The service reads 8192 bytes of a repository's answer. */
    static char body[11000];
    snprintf(body, sizeof(body), "{" COUNTS ",\"parent\":{\"description\":\"%s\",\"stargazers_count\":5}}", filler(10000));
    const zc_http_mock_answer_t script[] = { { .status = 200, .body = body } };
    zc_http_mock_script(script, 1);
    ask_repo("espressif", "esp-idf");
    is_the_repository();
}

TEST_CASE("a release is cut inside its notes, and what came before them is read", "[github]")
{
    /* The service reads 4096 bytes of a release's answer. */
    static char body[6000];
    snprintf(body, sizeof(body), "{" RELEASE_VALUES ",\"body\":\"%s\"}", filler(5000));
    const zc_http_mock_answer_t script[] = { { .status = 200, .body = body } };
    zc_http_mock_script(script, 1);
    ask_release();
    is_the_release();
}

TEST_CASE("counts past the size read are reported as cut", "[github]")
{
    static char body[11000];
    snprintf(body, sizeof(body), "{\"description\":\"%s\"," COUNTS "}", filler(10000));
    const zc_http_mock_answer_t script[] = { { .status = 200, .body = body } };
    zc_http_mock_script(script, 1);
    ask_repo("espressif", "esp-idf");
    TEST_ASSERT_EQUAL(ESP_ERR_INVALID_SIZE, s_err);
    TEST_ASSERT_EQUAL(0, counts_read());
}

TEST_CASE("a release that names a prerelease says so, and one with no name has none", "[github]")
{
    static const zc_http_mock_answer_t script[] = { {
        .status = 200,
        .body = "{\"tag_name\":\"v7.0-beta1\",\"name\":null,\"prerelease\":true,\"published_at\":\"2026-12-01T08:00:00Z\"}",
    } };
    zc_http_mock_script(script, 1);
    ask_release();
    TEST_ESP_OK(s_err);
    TEST_ASSERT_EQUAL_STRING("v7.0-beta1", s_release.tag);
    TEST_ASSERT_TRUE(s_release.has_prerelease && s_release.prerelease);
    TEST_ASSERT_FALSE(s_release.has_name);
    TEST_ASSERT_EQUAL_STRING("", s_release.name);
}

TEST_CASE("a repository that moved is reported with its 301", "[github]")
{
    static const zc_http_mock_answer_t script[] = { {
        .status = 301,
        .body = "{\"message\":\"Moved Permanently\",\"url\":\"https://api.github.com/repositories/66998893\"}",
    } };
    zc_http_mock_script(script, 1);
    ask_repo("espressif", "esp-idf");
    TEST_ASSERT_EQUAL(ESP_FAIL, s_err);
    TEST_ASSERT_EQUAL(301, s_repo.http_status);
    TEST_ASSERT_EQUAL(0, counts_read());
    TEST_ASSERT_EQUAL(1, zc_http_mock_requests());
}

TEST_CASE("over the rate limit nothing is reported, and GitHub is not asked again a minute later", "[github]")
{
    static const zc_http_mock_answer_t script[] = {
        { .status = 429, .body = "{\"message\":\"API rate limit exceeded for 203.0.113.7.\"}" },
        { .status = 200, .body = REPO },
    };
    zc_http_mock_script(script, 2);
    start();
    TEST_ESP_OK(zc_svc_github_repo("espressif", "esp-idf", on_repo, NULL));
    /* The service waits 15 minutes; left to the rate limit's spacing it would ask again after one. */
    TEST_ASSERT_FALSE(xSemaphoreTake(s_answered, pdMS_TO_TICKS(SPACING_MS + 15000)));
    TEST_ASSERT_EQUAL(0, s_times);
    TEST_ASSERT_EQUAL(1, zc_http_mock_requests());
}

TEST_CASE("the repository is served", "[github][host]")
{
    static const zc_http_mock_answer_t script[] = { { .status = 200, .body = REPO } };
    zc_http_mock_script(script, 1);
}
