// プロフィール README 用の「日別コミット数」カード (SVG) を生成する。
//
//   GITHUB_TOKEN=... node scripts/generate-commit-chart.mjs \
//     --user <login> [--days 30] [--timezone UTC] [--out assets/commit-activity.svg]
//
// - データは GitHub GraphQL API のコミットコントリビューション。プロフィールの
//   コントリビューショングラフに数えられるコミットと同じもので、トークンから
//   見えないリポジトリの分は含まれない。
// - 対象は --timezone での「昨日」までの --days 日間。当日は集計途中なので含めない。
//   そのため、同じ日に何度実行しても同じ SVG になる。
// - 依存パッケージなし。GitHub ホストランナーに同梱の Node.js (20 以上) で動く。

import { realpathSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export const MIN_DAYS = 7;
// contributions(first: 100) は「リポジトリ × 日」ごとに 1 件を返す。問い合わせる範囲は
// 対象期間に余白と当日を足した日数なので、この上限なら必ず 1 ページに収まる。
export const MAX_DAYS = 90;

const DEFAULT_DAYS = 30;
const DEFAULT_TIME_ZONE = "UTC";
const DEFAULT_OUTPUT = "assets/commit-activity.svg";
const DEFAULT_API_URL = "https://api.github.com/graphql";

const DAY_MS = 24 * 60 * 60 * 1000;
// GitHub が日付の境界をどのタイムゾーンで扱っても対象期間を取りこぼさないよう、
// 開始側を広めに問い合わせる。範囲外の日は集計時に捨てる。
const QUERY_PADDING_DAYS = 2;
const REQUEST_TIMEOUT_MS = 30_000;
// 一時的な失敗（通信エラーや 5xx）に備えた再試行までの待ち時間。
const RETRY_DELAYS_MS = [2_000, 5_000];

export const QUERY = `
query CommitActivity($login: String!, $from: DateTime!, $to: DateTime!) {
  user(login: $login) {
    contributionsCollection(from: $from, to: $to) {
      startedAt
      endedAt
      totalCommitContributions
      restrictedContributionsCount
      contributionCalendar {
        totalContributions
        weeks {
          contributionDays {
            date
            contributionCount
          }
        }
      }
      commitContributionsByRepository(maxRepositories: 100) {
        contributions(first: 100) {
          pageInfo {
            hasNextPage
          }
          nodes {
            occurredAt
            commitCount
          }
        }
      }
    }
  }
}`;

/** 引数や環境変数の誤り。再試行しても直らないので、使い方の誤りとして終了コード 2 で終える。 */
export class UsageError extends Error {}

/** すぐ再試行しても結果が変わらない API の失敗（認証エラーなど）。 */
class PermanentError extends Error {}

export function parseOptions(argv, env) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        user: { type: "string" },
        days: { type: "string" },
        timezone: { type: "string" },
        out: { type: "string" },
      },
    }));
  } catch (error) {
    throw new UsageError(error.message);
  }

  const user = values.user ?? env.GITHUB_REPOSITORY_OWNER ?? "";
  if (user.trim() === "") {
    throw new UsageError("--user is required (or set GITHUB_REPOSITORY_OWNER)");
  }

  const daysText = values.days ?? String(DEFAULT_DAYS);
  const days = /^\d+$/.test(daysText) ? Number(daysText) : Number.NaN;
  if (!(days >= MIN_DAYS && days <= MAX_DAYS)) {
    throw new UsageError(`--days must be an integer from ${MIN_DAYS} to ${MAX_DAYS} (got "${daysText}")`);
  }

  const timeZone = values.timezone ?? DEFAULT_TIME_ZONE;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new UsageError(`--timezone must be an IANA time zone such as Asia/Tokyo (got "${timeZone}")`);
  }

  const out = values.out ?? DEFAULT_OUTPUT;
  if (out.trim() === "") {
    throw new UsageError("--out must not be empty");
  }

  const token = env.GITHUB_TOKEN ?? "";
  if (token === "") {
    throw new UsageError("GITHUB_TOKEN is required");
  }

  return { user, days, timeZone, out, token, apiUrl: env.GITHUB_GRAPHQL_URL || DEFAULT_API_URL };
}

/** timeZone での「昨日」を末尾とする、連続した days 日分の日付 (YYYY-MM-DD) を古い順に返す。 */
export function listDays({ now, days, timeZone }) {
  const parts = new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const part = (type) => Number(parts.find((candidate) => candidate.type === type).value);
  // 日付の加減算は UTC の 0 時で行い、夏時間の影響を受けないようにする。
  const today = Date.UTC(part("year"), part("month") - 1, part("day"));
  return Array.from({ length: days }, (_, index) => toIsoDate(today - (days - index) * DAY_MS));
}

export function queryVariables({ user, dates, now }) {
  const from = Date.parse(`${dates[0]}T00:00:00Z`) - QUERY_PADDING_DAYS * DAY_MS;
  return { login: user, from: new Date(from).toISOString(), to: now.toISOString() };
}

export async function fetchContributions({ token, apiUrl, variables, fetchImpl = fetch, sleep = wait }) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await requestContributions({ token, apiUrl, variables, fetchImpl });
    } catch (error) {
      if (error instanceof PermanentError || attempt >= RETRY_DELAYS_MS.length) {
        throw error;
      }
      const delay = RETRY_DELAYS_MS[attempt];
      console.warn(`Attempt ${attempt + 1} failed (${error.message}); retrying in ${delay / 1000}s.`);
      await sleep(delay);
    }
  }
}

async function requestContributions({ token, apiUrl, variables, fetchImpl }) {
  const response = await fetchImpl(apiUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      // GitHub API は User-Agent のないリクエストを拒否する。
      "user-agent": "profile-commit-chart",
    },
    body: JSON.stringify({ query: QUERY, variables }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = await response.text();

  if (!response.ok) {
    const message = `GitHub API responded with HTTP ${response.status}: ${body.slice(0, 200)}`;
    // 4xx（認証エラーやレート制限）はすぐ再試行しても直らない。5xx だけを一時的な失敗として扱う。
    throw response.status >= 500 ? new Error(message) : new PermanentError(message);
  }

  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error("GitHub API returned a body that is not JSON");
  }
  if (Array.isArray(payload?.errors) && payload.errors.length > 0) {
    throw new Error(`GitHub API returned errors: ${payload.errors.map((error) => error?.message).join("; ")}`);
  }
  const collection = payload?.data?.user?.contributionsCollection;
  if (!Array.isArray(collection?.commitContributionsByRepository)) {
    throw new Error("GitHub API returned a response without commit contributions");
  }
  return collection;
}

/**
 * API の応答を日別のコミット数に集計する。
 * counts は dates と同じ並び。fetchedTotal は応答に含まれていた全コミット数（期間外の日も含む）。
 */
export function countCommitsPerDay(collection, dates) {
  const indexByDate = new Map(dates.map((date, index) => [date, index]));
  const counts = new Array(dates.length).fill(0);
  let fetchedTotal = 0;

  for (const repository of collection.commitContributionsByRepository) {
    const contributions = repository?.contributions;
    if (!Array.isArray(contributions?.nodes)) {
      throw new Error("GitHub API returned a repository without contribution days");
    }
    // 取りこぼしたまま少ない数を描くより、失敗させて前回のカードを残す。
    if (contributions.pageInfo?.hasNextPage) {
      throw new Error("A repository has more contribution days than fit in one page; use a smaller --days");
    }
    for (const node of contributions.nodes) {
      if (node === null) {
        continue;
      }
      const { occurredAt, commitCount } = node;
      const valid =
        typeof occurredAt === "string" &&
        /^\d{4}-\d{2}-\d{2}T/.test(occurredAt) &&
        Number.isInteger(commitCount) &&
        commitCount >= 0;
      if (!valid) {
        throw new Error(`GitHub API returned an unexpected contribution day: ${JSON.stringify(node)}`);
      }
      fetchedTotal += commitCount;
      // occurredAt は「その日」を指す日時なので、日付部分をそのまま日別のキーにする。
      const index = indexByDate.get(occurredAt.slice(0, 10));
      if (index !== undefined) {
        counts[index] += commitCount;
      }
    }
  }
  return { counts, fetchedTotal };
}

// ---- 描画 ---------------------------------------------------------------

// 大きさ・書体・色は、隣に並べる stats カード (transparent テーマ) に合わせている。
// 背景は透過なので、GitHub のライト／ダークどちらの背景でも読める色を使う。
const CARD = { width: 467, height: 195 };
const PLOT = { left: 52, right: 442, top: 62, bottom: 158 };
const COLOR = { accent: "#006AFF", text: "#417E87" };
const FONT_FAMILY = `'Segoe UI', Ubuntu, "Helvetica Neue", Sans-Serif`;

const MAX_BAR_WIDTH = 24;
const MIN_BAR_GAP = 2;
const BAR_CORNER_RADIUS = 4;
// 1 件だけの日が目盛りの都合で見えなくならないようにする最小の高さ。
const MIN_BAR_HEIGHT = 2;
const MAX_Y_INTERVALS = 4;
const X_LABEL_INTERVALS = [1, 2, 7, 14, 28];
const MIN_X_LABEL_SPACING = 48;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** 0 から始まり、最大値を含む切りのよい目盛り (最大 5 本) を返す。 */
export function yAxisTicks(maxCount) {
  for (let magnitude = 1; ; magnitude *= 10) {
    for (const multiplier of [1, 2, 5]) {
      const step = multiplier * magnitude;
      if (maxCount <= step * MAX_Y_INTERVALS) {
        const intervals = Math.max(1, Math.ceil(maxCount / step));
        return Array.from({ length: intervals + 1 }, (_, index) => index * step);
      }
    }
  }
}

export function renderChart({ user, dates, counts }) {
  const total = counts.reduce((sum, count) => sum + count, 0);
  const ticks = yAxisTicks(Math.max(...counts));
  const axisMax = ticks.at(-1);
  const plotHeight = PLOT.bottom - PLOT.top;
  const slot = (PLOT.right - PLOT.left) / dates.length;
  const barWidth = Math.min(MAX_BAR_WIDTH, slot - Math.max(MIN_BAR_GAP, slot * 0.3));
  const yOf = (value) => PLOT.bottom - (value / axisMax) * plotHeight;
  const centerOf = (index) => PLOT.left + (index + 0.5) * slot;

  const gridLines = ticks
    .filter((tick) => tick > 0)
    .map((tick) => `    <line x1="${PLOT.left}" x2="${PLOT.right}" y1="${fmt(yOf(tick))}" y2="${fmt(yOf(tick))}"/>`);
  const yLabels = ticks.map(
    (tick) => `    <text x="${PLOT.left - 8}" y="${fmt(yOf(tick))}" dy="0.35em">${tick}</text>`,
  );

  const bars = [];
  counts.forEach((count, index) => {
    if (count > 0) {
      const height = Math.max(MIN_BAR_HEIGHT, PLOT.bottom - yOf(count));
      bars.push(`    <path d="${barPath(centerOf(index) - barWidth / 2, PLOT.bottom - height, barWidth, height)}"/>`);
    }
  });

  // 最新の日付が必ず右端に出るよう、末尾から数えて一定間隔でラベルを置く。
  const labelInterval =
    X_LABEL_INTERVALS.find((interval) => interval * slot >= MIN_X_LABEL_SPACING) ?? X_LABEL_INTERVALS.at(-1);
  const xLabels = [];
  dates.forEach((date, index) => {
    if ((dates.length - 1 - index) % labelInterval === 0) {
      xLabels.push(`    <text x="${fmt(centerOf(index))}" y="${PLOT.bottom + 19}">${formatDay(date)}</text>`);
    }
  });

  const summary = `${plural(total, "commit")} in the last ${dates.length} days`;
  const perDay = dates.map((date, index) => `${date}: ${counts[index]}`).join(", ");

  return `${[
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD.width}" height="${CARD.height}" viewBox="0 0 ${CARD.width} ${CARD.height}" role="img" aria-labelledby="title desc">`,
    `  <title id="title">${escapeXml(user)}'s daily commits</title>`,
    `  <desc id="desc">${plural(total, "commit")} from ${dates[0]} to ${dates.at(-1)}. Per day: ${perDay}</desc>`,
    `  <style>`,
    `    .header { font: 600 18px ${FONT_FAMILY}; fill: ${COLOR.accent}; }`,
    // stats カードは Firefox でだけ見出しを小さくしている。並べたときに揃うよう同じ指定を入れる。
    `    @supports (-moz-appearance: auto) { .header { font-size: 15.5px; } }`,
    `    .label { font: 600 12px ${FONT_FAMILY}; fill: ${COLOR.text}; }`,
    `    .grid { stroke: ${COLOR.text}; stroke-opacity: 0.2; }`,
    `    .baseline { stroke: ${COLOR.text}; stroke-opacity: 0.5; }`,
    `    .bars { fill: ${COLOR.accent}; }`,
    `  </style>`,
    `  <text class="header" x="25" y="35">Daily Commits</text>`,
    `  <text class="label" x="${PLOT.right}" y="35" text-anchor="end">${summary}</text>`,
    `  <g class="grid">`,
    ...gridLines,
    `  </g>`,
    `  <g class="label" text-anchor="end">`,
    ...yLabels,
    `  </g>`,
    `  <g class="bars">`,
    ...bars,
    `  </g>`,
    `  <line class="baseline" x1="${PLOT.left}" x2="${PLOT.right}" y1="${PLOT.bottom}" y2="${PLOT.bottom}"/>`,
    `  <g class="label" text-anchor="middle">`,
    ...xLabels,
    `  </g>`,
    `</svg>`,
  ].join("\n")}\n`;
}

/** 上端だけ角を丸めた棒。基線側は四角のままにして、0 から伸びていることが分かるようにする。 */
function barPath(x, y, width, height) {
  const radius = Math.min(BAR_CORNER_RADIUS, width / 2, height);
  const right = x + width;
  const bottom = y + height;
  return [
    `M${fmt(x)},${fmt(bottom)}`,
    `V${fmt(y + radius)}`,
    `A${fmt(radius)},${fmt(radius)} 0 0 1 ${fmt(x + radius)},${fmt(y)}`,
    `H${fmt(right - radius)}`,
    `A${fmt(radius)},${fmt(radius)} 0 0 1 ${fmt(right)},${fmt(y + radius)}`,
    `V${fmt(bottom)}Z`,
  ].join("");
}

function fmt(value) {
  return String(Number(value.toFixed(2)));
}

function formatDay(isoDate) {
  const [, month, day] = isoDate.split("-").map(Number);
  return `${MONTHS[month - 1]} ${day}`;
}

function plural(count, noun) {
  return `${count.toLocaleString("en-US")} ${noun}${count === 1 ? "" : "s"}`;
}

function escapeXml(text) {
  const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return text.replace(/[&<>"']/g, (character) => entities[character]);
}

function toIsoDate(timestamp) {
  return new Date(timestamp).toISOString().slice(0, 10);
}

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

// ---- 実行 ---------------------------------------------------------------

/** 書きかけのファイルを残さないよう、同じディレクトリの一時ファイルに書いてから置き換える。 */
async function writeFileAtomic(file, contents) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, contents);
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function main() {
  const options = parseOptions(process.argv.slice(2), process.env);
  const now = new Date();
  const dates = listDays({ now, days: options.days, timeZone: options.timeZone });
  const variables = queryVariables({ user: options.user, dates, now });

  const collection = await fetchContributions({ token: options.token, apiUrl: options.apiUrl, variables });
  const { counts, fetchedTotal } = countCommitsPerDay(collection, dates);

  console.log(`Days: ${dates[0]} to ${dates.at(-1)} (${options.timeZone})`);
  console.log(`Queried: ${variables.from} to ${variables.to} (GitHub used ${collection.startedAt} to ${collection.endedAt})`);
  console.log(`Commits per day: ${counts.join(" ")}`);
  // グラフが空のときに原因を切り分けられるよう、プロフィールのコントリビューション
  // カレンダー（誰でも見られる数）も記録する。非公開リポジトリの分は、本人が
  // プロフィールで公開している場合だけ数に含まれる。
  const calendar = collection.contributionCalendar;
  const calendarDays = new Map(
    (calendar?.weeks ?? []).flatMap((week) =>
      (week?.contributionDays ?? []).map((day) => [day?.date, day?.contributionCount]),
    ),
  );
  console.log(
    `Profile calendar: ${calendar?.totalContributions ?? "?"} contributions in the queried range, ` +
      `${collection.restrictedContributionsCount ?? "?"} of them in private repositories ` +
      `(${collection.totalCommitContributions ?? "?"} commits visible to this token).`,
  );
  console.log(`Calendar per day: ${dates.map((date) => calendarDays.get(date) ?? "?").join(" ")}`);
  if (fetchedTotal < collection.totalCommitContributions) {
    // リポジトリ数が上限 (100) を超えた場合。描かれる数が実際より少なくなるので知らせる。
    warn(
      `GitHub reports ${collection.totalCommitContributions} commits in the queried range, ` +
        `but only ${fetchedTotal} were returned; the chart may undercount.`,
    );
  }

  const svg = renderChart({ user: options.user, dates, counts });
  await writeFileAtomic(options.out, svg);
  console.log(`Wrote ${options.out} (${counts.reduce((sum, count) => sum + count, 0)} commits).`);
}

const runningOnActions = process.env.GITHUB_ACTIONS === "true";

/** Actions 上では実行結果の画面に出る注釈として、それ以外では通常のログとして出力する。 */
function annotate(level, message) {
  const escaped = message.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  return runningOnActions ? `::${level} title=Commit chart::${escaped}` : `${level}: ${message}`;
}

function warn(message) {
  console.warn(annotate("warning", message));
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;

if (invokedDirectly) {
  main().catch((error) => {
    console.error(annotate("error", error instanceof Error ? error.message : String(error)));
    if (!(error instanceof UsageError)) {
      console.error(error);
    }
    process.exitCode = error instanceof UsageError ? 2 : 1;
  });
}
