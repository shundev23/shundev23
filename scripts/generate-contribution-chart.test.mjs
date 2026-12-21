// generate-contribution-chart.mjs のテスト。依存パッケージなしで実行できる:
//   node --test scripts/generate-contribution-chart.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MAX_DAYS,
  MIN_DAYS,
  UsageError,
  countContributionsPerDay,
  fetchContributions,
  listDays,
  parseOptions,
  queryVariables,
  renderChart,
  yAxisTicks,
} from "./generate-contribution-chart.mjs";

// ---- 対象期間 -------------------------------------------------------------

test("listDays ends on yesterday in the given time zone", () => {
  // 2026-12-20 15:17 UTC は、日本時間では 12/21 の 0:17。
  const now = new Date("2026-12-20T15:17:00Z");

  const tokyo = listDays({ now, days: 30, timeZone: "Asia/Tokyo" });
  assert.equal(tokyo.length, 30);
  assert.equal(tokyo[0], "2026-11-21");
  assert.equal(tokyo.at(-1), "2026-12-20");

  assert.equal(listDays({ now, days: 30, timeZone: "UTC" }).at(-1), "2026-12-19");
});

test("listDays crosses month, year and leap-day boundaries", () => {
  assert.deepEqual(listDays({ now: new Date("2027-01-02T03:00:00Z"), days: 7, timeZone: "UTC" }), [
    "2026-12-26",
    "2026-12-27",
    "2026-12-28",
    "2026-12-29",
    "2026-12-30",
    "2026-12-31",
    "2027-01-01",
  ]);
  assert.ok(listDays({ now: new Date("2028-03-02T12:00:00Z"), days: 7, timeZone: "UTC" }).includes("2028-02-29"));
});

test("listDays has no gap or duplicate across a daylight saving change", () => {
  // ニューヨークは 2026-11-01 に夏時間が終わり、その日だけ 25 時間ある。
  const days = listDays({ now: new Date("2026-11-05T12:00:00Z"), days: 10, timeZone: "America/New_York" });
  assert.deepEqual(days, [
    "2026-10-26",
    "2026-10-27",
    "2026-10-28",
    "2026-10-29",
    "2026-10-30",
    "2026-10-31",
    "2026-11-01",
    "2026-11-02",
    "2026-11-03",
    "2026-11-04",
  ]);
});

test("queryVariables asks for a range that starts before the first day", () => {
  const now = new Date("2026-12-20T15:17:00Z");
  const dates = listDays({ now, days: 30, timeZone: "Asia/Tokyo" });
  assert.deepEqual(queryVariables({ user: "octocat", dates, now }), {
    login: "octocat",
    from: "2026-11-19T00:00:00.000Z",
    to: "2026-12-20T15:17:00.000Z",
  });
});

// ---- 引数 -----------------------------------------------------------------

const env = { GITHUB_TOKEN: "token", GITHUB_REPOSITORY_OWNER: "octocat" };

test("parseOptions applies defaults", () => {
  assert.deepEqual(parseOptions([], env), {
    user: "octocat",
    days: 30,
    timeZone: "UTC",
    out: "assets/daily-contributions.svg",
    token: "token",
    apiUrl: "https://api.github.com/graphql",
  });
});

test("parseOptions reads flags and the API URL set by GitHub Actions", () => {
  const argv = ["--user", "hubot", "--days", "14", "--timezone", "Asia/Tokyo", "--out", "out/chart.svg"];
  const options = parseOptions(argv, { ...env, GITHUB_GRAPHQL_URL: "https://ghe.example/api/graphql" });
  assert.deepEqual(options, {
    user: "hubot",
    days: 14,
    timeZone: "Asia/Tokyo",
    out: "out/chart.svg",
    token: "token",
    apiUrl: "https://ghe.example/api/graphql",
  });
});

test("parseOptions rejects invalid input as a usage error", () => {
  const invalid = [
    [["--days", String(MIN_DAYS - 1)], env],
    [["--days", String(MAX_DAYS + 1)], env],
    [["--days", "30.5"], env],
    [["--days", "many"], env],
    [["--timezone", "Mars/Olympus_Mons"], env],
    [["--out", ""], env],
    [["--unknown"], env],
    [["extra"], env],
    [[], { GITHUB_REPOSITORY_OWNER: "octocat" }],
    [[], { GITHUB_TOKEN: "token" }],
  ];
  for (const [argv, environment] of invalid) {
    assert.throws(() => parseOptions(argv, environment), UsageError, JSON.stringify(argv));
  }
});

// ---- 集計 -----------------------------------------------------------------

/** [日付, 件数] の並びから、API が返す形（7 日ごとの週に区切られたカレンダー）を作る。 */
function calendarOf(...days) {
  const weeks = [];
  for (let start = 0; start < days.length; start += 7) {
    const contributionDays = days
      .slice(start, start + 7)
      .map(([date, contributionCount]) => ({ date, contributionCount }));
    weeks.push({ contributionDays });
  }
  return { weeks };
}

test("countContributionsPerDay picks the requested days across weeks and ignores the others", () => {
  const calendar = calendarOf(
    ["2026-12-12", 8],
    ["2026-12-13", 9],
    ["2026-12-14", 2],
    ["2026-12-15", 0],
    ["2026-12-16", 7],
    ["2026-12-17", 4],
    ["2026-12-18", 5],
    // ここから 2 週目
    ["2026-12-19", 0],
    ["2026-12-20", 1],
    ["2026-12-21", 6],
  );
  assert.equal(calendar.weeks.length, 2);
  assert.deepEqual(countContributionsPerDay(calendar, ["2026-12-18", "2026-12-19", "2026-12-20"]), [5, 0, 1]);
});

test("countContributionsPerDay refuses to draw when a requested day is missing", () => {
  const calendar = calendarOf(["2026-12-18", 2], ["2026-12-21", 1]);
  const dates = ["2026-12-18", "2026-12-19", "2026-12-20"];
  assert.throws(
    () => countContributionsPerDay(calendar, dates),
    /without 2 of the requested days \(first: 2026-12-19\)/,
  );
  assert.throws(() => countContributionsPerDay({ weeks: [] }, dates), /without 3 of the requested days/);
});

test("countContributionsPerDay rejects data it does not understand", () => {
  const unexpected = [
    { date: "2026-12-18", contributionCount: -1 },
    { date: "2026-12-18", contributionCount: "3" },
    { date: "2026-12-18", contributionCount: 1.5 },
    { date: "2026-12-18T08:00:00Z", contributionCount: 1 },
    { date: "yesterday", contributionCount: 1 },
    { contributionCount: 1 },
    { date: "2026-12-18" },
    null,
  ];
  for (const day of unexpected) {
    const calendar = { weeks: [{ contributionDays: [day] }] };
    assert.throws(
      () => countContributionsPerDay(calendar, ["2026-12-18"]),
      /unexpected calendar day/,
      JSON.stringify(day),
    );
  }
  for (const week of [{}, null, { contributionDays: "none" }]) {
    assert.throws(() => countContributionsPerDay({ weeks: [week] }, ["2026-12-18"]), /week without days/);
  }
});

// ---- 描画 -----------------------------------------------------------------

test("yAxisTicks picks round steps that cover the largest value", () => {
  const expected = [
    [0, [0, 1]],
    [1, [0, 1]],
    [3, [0, 1, 2, 3]],
    [4, [0, 1, 2, 3, 4]],
    [5, [0, 2, 4, 6]],
    [11, [0, 5, 10, 15]],
    [20, [0, 5, 10, 15, 20]],
    [47, [0, 20, 40, 60]],
    [1204, [0, 500, 1000, 1500]],
  ];
  for (const [maxCount, ticks] of expected) {
    assert.deepEqual(yAxisTicks(maxCount), ticks, `max ${maxCount}`);
  }
});

const lastDays = (days) => listDays({ now: new Date("2026-12-21T01:00:00Z"), days, timeZone: "Asia/Tokyo" });

test("renderChart draws one bar per active day and always gives the same output", () => {
  const dates = lastDays(30);
  const counts = dates.map((_, index) => (index % 3 === 0 ? index + 1 : 0));
  const total = counts.reduce((sum, count) => sum + count, 0);

  const svg = renderChart({ user: "octocat", dates, counts });

  assert.equal(svg, renderChart({ user: "octocat", dates, counts }));
  assert.equal(svg.match(/<path /g).length, counts.filter((count) => count > 0).length);
  assert.ok(svg.includes(">Daily Contributions<"));
  assert.ok(svg.includes(`>${total} in the last 30 days<`));
  assert.ok(svg.includes(`>${total} contributions from 2026-11-21 to 2026-12-20. Per day: 2026-11-21: 1, 2026-11-22: 0`));
  assert.ok(svg.startsWith("<svg ") && svg.endsWith("</svg>\n"));
});

test("renderChart handles a period without contributions", () => {
  const dates = lastDays(30);
  const svg = renderChart({ user: "octocat", dates, counts: dates.map(() => 0) });
  assert.ok(!svg.includes("<path "));
  assert.ok(svg.includes(">0 in the last 30 days<"));
  assert.ok(svg.includes(">0 contributions from "));
  assert.doesNotMatch(svg, /NaN|Infinity|undefined/);
});

test("renderChart uses the singular for a single contribution", () => {
  const dates = lastDays(7);
  const svg = renderChart({ user: "octocat", dates, counts: [0, 0, 1, 0, 0, 0, 0] });
  assert.ok(svg.includes(">1 in the last 7 days<"));
  assert.ok(svg.includes(">1 contribution from "));
});

test("renderChart keeps a single contribution visible next to a very busy day", () => {
  const dates = lastDays(30);
  const counts = dates.map((_, index) => [1, 1000][index] ?? 0);
  const svg = renderChart({ user: "octocat", dates, counts });
  assert.ok(svg.includes(">1,001 in the last 30 days<"));

  const baseline = Number(svg.match(/class="baseline"[^>]* y1="([\d.]+)"/)[1]);
  // 棒の上端の y 座標は、左上の角を描く円弧の終点に現れる。
  const tops = [...svg.matchAll(/<path d="[^"]*? 0 0 1 [\d.]+,([\d.]+)H/g)].map(([, y]) => Number(y));
  assert.equal(tops.length, 2);
  assert.ok(baseline - Math.max(...tops) >= 2, `shortest bar is ${baseline - Math.max(...tops)}px tall`);
});

test("renderChart escapes the user name", () => {
  const dates = lastDays(7);
  const svg = renderChart({ user: `<&"'>`, dates, counts: dates.map(() => 0) });
  assert.ok(svg.includes(`<title id="title">&lt;&amp;&quot;&#39;&gt;'s daily contributions</title>`));
});

test("renderChart keeps date labels apart and labels the latest day for every period", () => {
  for (const days of [MIN_DAYS, 14, 30, 60, MAX_DAYS]) {
    const dates = lastDays(days);
    const svg = renderChart({ user: "octocat", dates, counts: dates.map(() => 1) });

    const [, axis] = svg.match(/text-anchor="middle">([\s\S]*?)<\/g>/);
    const labels = [...axis.matchAll(/<text x="([\d.]+)"[^>]*>([^<]+)<\/text>/g)];
    const positions = labels.map(([, x]) => Number(x));

    assert.ok(labels.length >= 4, `${days} days: ${labels.length} labels`);
    assert.equal(labels.at(-1)[2], "Dec 20", `${days} days`);
    positions.slice(1).forEach((x, index) => {
      assert.ok(x - positions[index] >= 48, `${days} days: labels ${index} and ${index + 1} are too close`);
    });
  }
});

// ---- API 呼び出し -----------------------------------------------------------

const emptyCollection = {
  restrictedContributionsCount: 0,
  contributionCalendar: { totalContributions: 0, weeks: [] },
};
const success = () => Response.json({ data: { user: { contributionsCollection: emptyCollection } } });

/** 用意した応答を順に返す fetch の代役。関数を渡すと、その呼び出し時に実行する（例外を投げる用）。 */
function fakeFetch(...responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const next = responses[Math.min(calls.length, responses.length) - 1];
    return typeof next === "function" ? next() : next;
  };
  return { calls, fetchImpl };
}

function request(t, fetchImpl) {
  t.mock.method(console, "warn", () => {});
  const waits = [];
  const promise = fetchContributions({
    token: "secret-token",
    apiUrl: "https://api.example/graphql",
    variables: { login: "octocat", from: "2026-11-19T00:00:00.000Z", to: "2026-12-20T15:17:00.000Z" },
    fetchImpl,
    sleep: async (milliseconds) => waits.push(milliseconds),
  });
  return { promise, waits };
}

test("fetchContributions sends the query with the token and returns the collection", async (t) => {
  const { calls, fetchImpl } = fakeFetch(success());
  const { promise, waits } = request(t, fetchImpl);

  assert.deepEqual(await promise, emptyCollection);
  assert.equal(calls.length, 1);
  assert.deepEqual(waits, []);
  assert.equal(calls[0].url, "https://api.example/graphql");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.authorization, "Bearer secret-token");
  const body = JSON.parse(calls[0].init.body);
  assert.match(body.query, /contributionCalendar/);
  assert.deepEqual(body.variables, {
    login: "octocat",
    from: "2026-11-19T00:00:00.000Z",
    to: "2026-12-20T15:17:00.000Z",
  });
});

test("fetchContributions retries temporary failures", async (t) => {
  const { calls, fetchImpl } = fakeFetch(
    () => {
      throw new TypeError("fetch failed");
    },
    new Response("Bad Gateway", { status: 502 }),
    success(),
  );
  const { promise, waits } = request(t, fetchImpl);

  assert.deepEqual(await promise, emptyCollection);
  assert.equal(calls.length, 3);
  assert.deepEqual(waits, [2000, 5000]);
});

test("fetchContributions gives up after three attempts", async (t) => {
  const errors = () => Response.json({ errors: [{ message: "Something went wrong" }] });
  const { calls, fetchImpl } = fakeFetch(errors, errors, errors, success);
  const { promise } = request(t, fetchImpl);

  await assert.rejects(promise, /Something went wrong/);
  assert.equal(calls.length, 3);
});

test("fetchContributions does not retry client errors", async (t) => {
  const unauthorized = fakeFetch(new Response('{"message":"Bad credentials"}', { status: 401 }), success());
  await assert.rejects(request(t, unauthorized.fetchImpl).promise, (error) => {
    assert.match(error.message, /HTTP 401: \{"message":"Bad credentials"\}/);
    assert.ok(!error.message.includes("secret-token"));
    return true;
  });
  assert.equal(unauthorized.calls.length, 1);

  const limited = new Response("rate limit exceeded", { status: 403, headers: { "retry-after": "60" } });
  const rateLimited = fakeFetch(limited, success());
  await assert.rejects(request(t, rateLimited.fetchImpl).promise, /HTTP 403/);
  assert.equal(rateLimited.calls.length, 1);
});

test("fetchContributions reports the errors GitHub returns", async (t) => {
  const unknownUser = () =>
    Response.json({
      data: { user: null },
      errors: [{ type: "NOT_FOUND", message: "Could not resolve to a User with the login of 'nobody'." }],
    });
  const { promise } = request(t, fakeFetch(unknownUser).fetchImpl);
  await assert.rejects(promise, /Could not resolve to a User with the login of 'nobody'\./);
});

test("fetchContributions rejects a response without a contribution calendar", async (t) => {
  for (const collection of [{}, { contributionCalendar: {} }, { contributionCalendar: { weeks: null } }]) {
    const odd = () => Response.json({ data: { user: { contributionsCollection: collection } } });
    const { promise } = request(t, fakeFetch(odd).fetchImpl);
    await assert.rejects(promise, /without a contribution calendar/, JSON.stringify(collection));
  }
});
