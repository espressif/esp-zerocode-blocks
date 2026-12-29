/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include <string.h>

#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "zc_svc_github.h"
#include "zc_test.h"

/* Every case is one request: GitHub's limit spaces two a minute apart, and
 * allows this address 60 an hour. pytest_github.py asks about the same
 * repository. */
#define OWNER "espressif"
#define REPO "esp-idf"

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

static void answered_once(void)
{
    TEST_ASSERT_TRUE_MESSAGE(xSemaphoreTake(s_answered, pdMS_TO_TICKS(45000)), "no answer in 45 s");
    TEST_ASSERT_EQUAL(1, s_times);
}

static void ask_repo(const char *owner, const char *repo)
{
    s_answered = xSemaphoreCreateCounting(2, 0);
    TEST_ESP_OK(zc_svc_github_repo(owner, repo, on_repo, NULL));
    answered_once();
}

TEST_CASE("the counts of a repository are read", "[github][host]")
{
    ask_repo(OWNER, REPO);
    TEST_ESP_OK(s_err);
    TEST_ASSERT_EQUAL(200, s_repo.http_status);
    TEST_ASSERT_TRUE(s_repo.has_stars && s_repo.has_forks && s_repo.has_open_issues && s_repo.has_pushed_at);
    zc_test_report("stars", "%u", (unsigned)s_repo.stars);
    zc_test_report("forks", "%u", (unsigned)s_repo.forks);
    zc_test_report("open_issues", "%u", (unsigned)s_repo.open_issues);
    zc_test_report("pushed_at", "%s", s_repo.pushed_at);
}

TEST_CASE("the latest release is read", "[github][host]")
{
    s_answered = xSemaphoreCreateCounting(2, 0);
    TEST_ESP_OK(zc_svc_github_latest_release(OWNER, REPO, on_release, NULL));
    answered_once();
    TEST_ESP_OK(s_err);
    TEST_ASSERT_EQUAL(200, s_release.http_status);
    TEST_ASSERT_TRUE(s_release.has_tag && s_release.has_name && s_release.has_published_at && s_release.has_prerelease);
    zc_test_report("tag", "%s", s_release.tag);
    zc_test_report("name", "%s", s_release.name);
    zc_test_report("published_at", "%s", s_release.published_at);
    zc_test_report("prerelease", "%d", s_release.prerelease);
}

TEST_CASE("a repository that does not exist is refused", "[github][host]")
{
    ask_repo(OWNER, "no-such-repository-zc-block-test");
    TEST_ASSERT_EQUAL(ESP_FAIL, s_err);
    TEST_ASSERT_EQUAL(404, s_repo.http_status);
    TEST_ASSERT_FALSE(s_repo.has_stars || s_repo.has_forks || s_repo.has_open_issues || s_repo.has_pushed_at);
}
