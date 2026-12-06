// © 2026 Neiil Apshankar. All rights reserved. Personal project — not an app, platform, or business. See NOTICE.md.
/* Scores, results, fixtures and league tables, read by the READER'S OWN BROWSER from ESPN's public scoreboard API.

Why here and not on the newspaper's server: ESPN refuses requests from cloud servers (since early December 2026 the
server got 403s and empty feeds, so the sports page showed nothing). ESPN's API allows any web page to read it
(Access-Control-Allow-Origin: *), so each reader's browser reads only the league it is showing, as ESPN's own site
does. Every game links to ESPN's page, so each number can be checked there.

It runs as a Streamlit component (press/scores_component/index.html): the newspaper sends its settings ({mode: "all" |
"league" | "tables", league, leagues, news}) and styles, the script sizes its own frame, and it reports back whether
ESPN answered (once per visit and whenever that changes), which the newspaper keeps in its health file so a failure
gets noticed (press/health.py). It keeps itself current: every PAGE_LIVE seconds while a game is on or about to start (reading only the days with a game on),
otherwise every PAGE_CALM seconds, and never while the page is hidden. The functions under "pure" take ESPN's JSON or
games and return text or HTML, so the tests (tests/test_press_scores.py, run in headless Chrome) check them directly.
*/
"use strict";

const ESPN = {
  site: "https://site.api.espn.com/apis/site/v2/sports/",
  standings: "https://site.api.espn.com/apis/v2/sports/",
};
const ET = "America/New_York";
const PAGE_LIVE = 30;          // seconds between refreshes while a game is on or due within PAGE_CALM
const PAGE_CALM = 5 * 60;      // ... and while nothing is
const LATE_START = 3 * 3600;   // a game still not started this long after its start time no longer counts as due
const WINDOW = { league: [-2, 7], all: [-2, 3] };   // days around today (Eastern) read for leagues that play most days
const CALLED_OFF = { STATUS_POSTPONED: "Postponed", STATUS_CANCELED: "Canceled", STATUS_SUSPENDED: "Suspended",
                     STATUS_ABANDONED: "Abandoned", STATUS_FORFEIT: "Forfeit" };
const LEADER_UNITS = { points: "pts", rebounds: "reb", assists: "ast" };
const GOALS = new Set(["Goal", "Penalty - Scored", "Own Goal", "Goal - Header", "Goal - Free-kick"]);

// ---- pure: text and HTML helpers -------------------------------------------------------------

function esc(text) {
  return String(text ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#x27;" }[c]));
}
function url(link) { return /^https?:\/\//.test(String(link || "")) ? esc(link) : "#"; }
function img(link, cls = "", alt = "") {
  return /^https:\/\//.test(String(link || "")) ? `<img class="${cls}" src="${url(link)}" alt="${esc(alt)}" loading="lazy">` : "";
}
/** The paper uses no dashes: a dash between numbers becomes a hyphen (6–4 to 6-4), any other dash a comma. */
function nodash(text) {
  let t = String(text || "").replace(/(\d)\s*[–—]\s*(?=\d)/g, "$1-");
  t = t.replace(/\s*[—–]\s*|\s+-\s+/g, ", ").replace(/(,\s*){2,}/g, ", ");
  return t.replace(/^,\s*|,\s*$/g, "").replace(/ ,/g, ",").trim();
}
function ordinal(n) {
  const s = (n % 100 >= 10 && n % 100 <= 20) ? "th" : ({ 1: "st", 2: "nd", 3: "rd" }[n % 10] || "th");
  return `${n}${s}`;
}
function parts(date, opts) {
  const out = {};
  for (const p of new Intl.DateTimeFormat("en-US", { timeZone: ET, ...opts }).formatToParts(date)) out[p.type] = p.value;
  return out;
}
/** "Sat, Nov 21" in Eastern time. */
function dayShort(d) { const p = parts(d, { weekday: "short", month: "short", day: "numeric" }); return `${p.weekday}, ${p.month} ${p.day}`; }
/** "Monday, November 23" in Eastern time. */
function dayLong(d) { const p = parts(d, { weekday: "long", month: "long", day: "numeric" }); return `${p.weekday}, ${p.month} ${p.day}`; }
/** "11:30 AM" in Eastern time. */
function clockTime(d, seconds = false) {
  const p = parts(d, { hour: "numeric", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}), hour12: true });
  return `${p.hour}:${p.minute}${seconds ? ":" + p.second : ""} ${p.dayPeriod}`;
}
/** YYYYMMDD for the Eastern date `offset` days from `now` (ESPN files games under Eastern dates). */
function espnDay(now, offset) {
  const p = parts(new Date(now.getTime() + offset * 86400000), { year: "numeric", month: "2-digit", day: "2-digit" });
  return `${p.year}${p.month}${p.day}`;
}
function when(text) { const t = Date.parse(text || ""); return Number.isNaN(t) ? null : new Date(t); }

// ---- pure: ESPN's JSON to games -----------------------------------------------------------------

function side(c) {
  const t = c.team || {};
  return { name: t.displayName || "", abbr: t.abbreviation || "", score: c.score ?? "",
           record: ((c.records || [{}])[0] || {}).summary || "", logo: t.logo || "", winner: !!c.winner };
}
function link(e) {
  const links = e.links || [];
  const best = links.find((l) => (l.rel || []).some((r) => r === "gamecast" || r === "summary"));
  return (best || links[0] || {}).href || "";
}
function headshot(athlete) {
  let h = athlete.headshot;
  h = (h && typeof h === "object") ? h.href || "" : h || "";
  return String(h).startsWith("https://") ? h : "";
}
function liveFields(raw) {
  return { clock: String(raw.displayClock || ""), period: parseInt(raw.period || 0, 10) || 0,
           status_name: ((raw.type || {}).name || "") };
}
/** One team game (every league but tennis), or null when ESPN's entry has no home and away sides. */
function teamGame(league, kind, e, day = "") {
  const comp = (e.competitions || [{}])[0] || {};
  const sides = {};
  for (const c of comp.competitors || []) sides[c.homeAway] = c;
  if (!sides.home || !sides.away) return null;
  const raw = e.status || comp.status || {};
  const status = raw.type || {};
  const state = status.state || "";
  const standouts = [], faces = [];
  if (kind === "soccer") {
    for (const d of comp.details || []) {
      const what = (d.type || {}).text;
      if (GOALS.has(what)) {
        const who = (d.athletesInvolved || []).map((a) => a.displayName || "").join(", ");
        const own = what.includes("Own") ? " (own goal)" : "";
        standouts.push(`${who}${own} ${(d.clock || {}).displayValue || ""}`.trim());
      }
    }
  } else if (state !== "pre") {           // before a game ESPN lists season leaders, not this game's
    for (const group of comp.leaders || []) {          // NFL: the game's passing, rushing, receiving
      const top = (group.leaders || [{}])[0] || {};
      if ((top.athlete || {}).displayName) {
        standouts.push(`${top.athlete.displayName}: ${top.displayValue || ""}`);
        faces.push(headshot(top.athlete));
      }
    }
    for (const c of [sides.away, sides.home]) {        // NBA, NHL: each team's best all-round line
      const groups = c.leaders || [];
      const group = groups.find((g) => g.name === "rating") || groups.find((g) => g.name === "points") || groups[0];
      const top = ((group || {}).leaders || [{}])[0] || {};
      if ((top.athlete || {}).displayName) {
        const unit = group.name === "rating" ? "" : (LEADER_UNITS[group.name] || group.name || "");
        standouts.push(`${top.athlete.displayName} (${(c.team || {}).abbreviation || ""}) ${top.displayValue || ""} ${unit}`.trim());
        faces.push(headshot(top.athlete));
      }
    }
  }
  const heads = comp.headlines || [];
  const recap = heads.find((h) => h.type === "Recap") || (state === "post" ? heads[0] || {} : {});
  const periods = ["away", "home"].map((k) => (sides[k].linescores || []).map((l) => String(l.displayValue ?? l.value ?? "")));
  return {
    league, state, status: status.shortDetail || "", start: when(e.date), away: side(sides.away), home: side(sides.home),
    standouts: standouts.slice(0, 6), link: link(e), event: "", faces: faces.slice(0, 6),
    recap_title: recap.shortLinkText || "", recap: String(recap.description || "").replace(/^[—–-]\s*/, "").trim(),
    venue: (comp.venue || {}).fullName || "", periods: periods.every((p) => p.length) ? periods : null,
    id: String(e.id ?? ""), day, tbd: comp.timeValid === false, ...liveFields(raw),
  };
}
function player(c) {
  if ((c.athlete || {}).displayName) return c.athlete.displayName;
  const roster = (c.roster || {}).athletes || c.athletes || [];
  const names = roster.map((a) => a.displayName || (a.athlete || {}).displayName || "").filter(Boolean);
  return names.join(" / ") || (c.team || {}).displayName || "";
}
/** Singles matches from one ESPN tennis event (doubles left out). */
function tennisGames(league, e) {
  const out = [];
  for (const group of e.groupings || []) {
    const label = (group.grouping || {}).displayName || "";
    if (label.includes("Doubles")) continue;
    for (const c of group.competitions || []) {
      const players = c.competitors || [];
      if (players.length !== 2) continue;
      const raw = c.status || {};
      const status = raw.type || {};
      const sides = players.map((p) => ({
        name: player(p), abbr: "", record: "", logo: "", winner: !!p.winner,
        score: (p.linescores || []).filter((ls) => ls.value != null).map((ls) => String(Math.trunc(ls.value))).join(" "),
      }));
      out.push({ league, state: status.state || "", status: status.shortDetail || "", start: when(c.date),
                 away: sides[0], home: sides[1], standouts: [], link: link(e), event: `${e.name || ""} · ${label}`,
                 faces: [], recap_title: "", recap: "", venue: "", periods: null, id: String(c.id ?? ""), day: "",
                 tbd: false, ...liveFields(raw) });
    }
  }
  return out;
}
/** Each conference or league table, best first, every team. */
function standings(league, kind, data) {
  const out = {};
  for (const conf of data.children || [data]) {
    let entries = [...((conf.standings || {}).entries || [])];
    for (const div of conf.children || []) entries = entries.concat((div.standings || {}).entries || []);
    const rows = entries.map((e) => {
      const st = {};
      for (const s of e.stats || []) st[s.name] = s;
      const val = (k) => (st[k] || {}).displayValue || "";
      const num = (k) => Number((st[k] || {}).value || 0);
      const team = (e.team || {}).displayName || "";
      if (kind === "soccer") return { row: { Team: team, P: val("gamesPlayed"), W: val("wins"), D: val("ties"), L: val("losses"),
                                             GD: val("pointDifferential"), Pts: val("points") }, sort: [num("points"), num("pointDifferential")] };
      if (league === "NHL") return { row: { Team: team, GP: val("gamesPlayed"), W: val("wins"), L: val("losses"), OTL: val("otLosses"),
                                            PTS: val("points") }, sort: [num("points"), num("wins")] };
      const row = { Team: team, W: val("wins"), L: val("losses") };
      if (league === "NFL") row.T = val("ties");
      row.PCT = val("winPercent");
      if (league === "NBA") row.GB = val("gamesBehind");
      return { row, sort: [num("winPercent"), num("wins")] };
    });
    rows.sort((a, b) => (b.sort[0] - a.sort[0]) || (b.sort[1] - a.sort[1]));
    if (rows.length) out[conf.name || league] = rows.map((r) => r.row);
  }
  return out;
}

// ---- pure: where a game is -------------------------------------------------------------------------

const FAR = 8.64e15;
/** [live now, results newest first, coming up soonest first]: n results, `ahead` upcoming games (default n). */
function split(games, n = 10, ahead = null) {
  const t = (g) => (g.start ? g.start.getTime() : FAR);
  const live = games.filter((g) => g.state === "in");
  const done = games.filter((g) => g.state === "post").sort((a, b) => t(b) - t(a)).slice(0, n);
  const next = games.filter((g) => g.state === "pre").sort((a, b) => t(a) - t(b)).slice(0, ahead || n);
  return [live, done, next];
}
/** '4th quarter', '2nd period', '2nd half', 'Set 3', 'Overtime', 'Shootout'. */
function periodName(g, sport) {
  const p = g.period;
  if (p <= 0) return "";
  if (sport === "soccer") return { 1: "1st half", 2: "2nd half", 3: "Extra time", 4: "Extra time", 5: "Penalties" }[p] || "";
  if (sport === "tennis") return `Set ${p}`;
  const regular = sport === "hockey" ? 3 : 4;
  if (p <= regular) return `${ordinal(p)} ${sport === "hockey" ? "period" : "quarter"}`;
  if (sport === "hockey" && /\bSO\b/.test(g.status.toUpperCase())) return "Shootout";
  return p === regular + 1 ? "Overtime" : `${ordinal(p - regular)} overtime`;
}
/** A game in progress in words: '4th quarter · 8:20', 'Halftime', 'End of 2nd period', "1st half · 33'". */
function liveDetail(g, sport) {
  const period = periodName(g, sport);
  if (g.status_name === "STATUS_HALFTIME") return "Halftime";
  if (g.status_name === "STATUS_END_PERIOD" && period) return "End of " + (/^\d/.test(period) ? period : period.toLowerCase());
  if (g.status_name.includes("DELAY")) return g.status || "Delayed";
  if (period && g.clock && !["0:00", "0.0", "0"].includes(g.clock) && !period.startsWith("Set")) return `${period} · ${g.clock}`;
  return period || g.status;
}
/** How a finished game ended when not in regular time: 'overtime', 'shootout', 'on penalties'. */
function finalDetail(g) {
  const s = `${g.status} ${g.status_name}`.toUpperCase();
  if (s.includes("PEN")) return "on penalties";
  if (s.includes("AET")) return "after extra time";
  if (/\bSO\b/.test(s)) return "shootout";
  const m = s.match(/(\d*)OT\b/);
  if (m) return (m[1] === "" || m[1] === "1") ? "overtime" : `${ordinal(parseInt(m[1], 10))} overtime`;
  return "";
}
/** [badge, words]: ['LIVE', '4th quarter · 8:20'], ['FINAL', 'Overtime · Sat, Nov 21'], ['Postponed', 'Sun, Nov 29'],
    or for a game to come no badge and its start ('Mon, Nov 23 · 11:30 AM ET'). */
function gameState(g, sport) {
  const day = g.start ? dayShort(g.start) : "";
  if (g.state === "in") return ["LIVE", liveDetail(g, sport)];
  if (g.state === "post") {
    if (CALLED_OFF[g.status_name]) return [CALLED_OFF[g.status_name], day];
    const how = finalDetail(g);
    return ["FINAL", [how ? how[0].toUpperCase() + how.slice(1) : "", day].filter(Boolean).join(" · ")];
  }
  if (!g.start) return ["", g.status];
  if (g.tbd) return ["", `${day} · time to be set`];
  return ["", `${day} · ${clockTime(g.start)} ET`];
}
/** Seconds until a game that hasn't started is due (negative once its start has passed), or null when it doesn't count. */
function due(g, now) {
  if (g.state !== "pre" || g.tbd || !g.start) return null;
  const wait = (g.start.getTime() - now.getTime()) / 1000;
  return wait > -LATE_START ? wait : null;
}
/** Seconds between refreshes: PAGE_LIVE while a game is on or due within PAGE_CALM, else PAGE_CALM. */
function refreshEvery(games, now) {
  const on = games.some((g) => g.state === "in") || games.some((g) => { const w = due(g, now); return w !== null && w <= PAGE_CALM; });
  return on ? PAGE_LIVE : PAGE_CALM;
}
/** The days to read again for a live update (those with a game on or due), or null: read the whole board again. */
function hotDays(games, now) {
  const hot = games.filter((g) => g.state === "in" || ((w) => w !== null && w <= PAGE_LIVE)(due(g, now)));
  if (!hot.length || hot.some((g) => !g.day)) return null;
  return [...new Set(hot.map((g) => g.day))].sort();
}

// ---- pure: HTML ------------------------------------------------------------------------------------

function sportOf(cfg, g) { return ((cfg.leagues[g.league] || {}).path || "").split("/")[0]; }
function isSoccer(cfg, g) { return (cfg.leagues[g.league] || {}).kind === "soccer"; }
function whenHTML(cfg, g) {
  const [badge, words] = gameState(g, sportOf(cfg, g));
  const cls = ({ LIVE: " live", FINAL: "" })[badge] ?? " off";
  return (badge ? `<span class="badge${cls}">${esc(badge)}</span>` : "") + esc(words);
}
/** One game: teams with logos, scores by period, ESPN's recap, the top performers with photos. */
function gameCard(cfg, g) {
  const soccer = isSoccer(cfg, g);
  const [a, b] = soccer ? [g.home, g.away] : [g.away, g.home];
  const per = g.periods || [[], []];
  const [pa, pb] = soccer && g.periods ? [per[1], per[0]] : per;
  const row = (s, p) => `<div class="row${s.winner ? " win" : ""}">${img(s.logo) || "<span></span>"}`
    + `<span>${esc(s.name)}<span class="rec">${esc(s.record)}</span></span>`
    + `<span class="per">${g.state !== "pre" ? esc(p.join(" ")) : ""}</span>`
    + `<span class="sc">${g.state !== "pre" ? esc(s.score) : ""}</span></div>`;
  let recap = "";
  if (g.recap_title || g.recap) {
    recap = `<div class="recap"><b>${esc(nodash(g.recap_title))}</b>${esc(nodash(g.recap.replace(/\.\.\./g, "…")))} `
      + `<span class="cred">(ESPN recap)</span></div>`;
  }
  let stars = "";
  if (g.standouts.length && g.state !== "pre") {
    stars = '<div class="stars">' + g.standouts.slice(0, 4).map((s, i) => `<span class="star">${img(g.faces[i] || "")}${esc(s)}</span>`).join("") + "</div>";
  }
  const label = g.state === "pre" ? "Preview" : "Box score";
  const lnk = g.link ? `<div class="links"><a href="${url(g.link)}" target="_blank" rel="noopener">${label} on ESPN</a></div>` : "";
  const venue = g.venue ? `<span class="venue">${esc(g.venue)}</span>` : "";
  const event = g.event ? `<span class="venue">${esc(g.event)}</span>` : "";
  const cls = ({ in: " live", pre: " pre" })[g.state] || "";
  return `<div class="x gc${cls}"><div class="top"><span class="when">${whenHTML(cfg, g)}</span>${venue}${event}</div>`
    + `${row(a, pa)}${row(b, pb)}${recap}${stars}${lnk}</div>`;
}
/** Upcoming games under a heading for each day. */
function byDay(cfg, games) {
  const out = [];
  let last;
  for (const g of games) {
    const d = g.start ? dayLong(g.start) : null;
    if (d !== last) { out.push(`<div class="x day">${d ? esc(d) : "Date to be set"}</div>`); last = d; }
    out.push(gameCard(cfg, g));
  }
  return out.join("");
}
/** One line per game for the all-sports view, with team logos and a date. */
function gameLine(cfg, g) {
  const soccer = isSoccer(cfg, g);
  const logo = img(soccer ? g.home.logo : g.away.logo, "tl");
  let text, sub;
  if (g.state === "pre") {
    const [a, b] = soccer ? [g.home, g.away] : [g.away, g.home];
    text = `${esc(a.name)} ${soccer ? "v" : "at"} ${esc(b.name)}`;
    sub = whenHTML(cfg, g) + (g.event ? esc(" · " + g.event) : "");
  } else if (g.event) {        // tennis: winner first, sets as 6-4 7-5
    const [w, l] = g.away.winner ? [g.away, g.home] : [g.home, g.away];
    const ls = l.score.split(" ");
    const sets = w.score.split(" ").map((x, i) => (ls[i] !== undefined ? `${x}-${ls[i]}` : "")).filter(Boolean).join(" ");
    text = `<b>${esc(w.name)}</b> ${g.state === "post" ? "beat" : "vs"} ${esc(l.name)} ${esc(sets)}`;
    sub = whenHTML(cfg, g) + " · " + esc(g.event);
  } else {
    const [a, b] = soccer ? [g.home, g.away] : [g.away, g.home];
    const name = (s) => (s.winner ? `<b>${esc(s.name)}</b>` : esc(s.name));
    text = `${name(a)} ${esc(a.score)}, ${name(b)} ${esc(b.score)}`;
    sub = whenHTML(cfg, g);
    if (g.recap_title) sub += `<br><span class="soft">${esc(nodash(g.recap_title))}</span>`;
    else if (g.standouts.length) sub += " · " + esc(g.standouts.slice(0, 2).join(" · "));
  }
  const label = g.state === "pre" ? "preview" : "box score";
  const lnk = g.link ? ` · <a class="acc" href="${url(g.link)}" target="_blank" rel="noopener">${label}</a>` : "";
  return `<div class="g">${logo}<div class="tx">${text}<small>${sub}${lnk}</small></div></div>`;
}
function tableHTML(rows) {
  if (!rows.length) return "";
  const cols = Object.keys(rows[0]);
  return `<div class="tw"><table class="x t"><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join("")}</tr>`
    + rows.map((r) => "<tr>" + cols.map((c) => `<td>${esc(r[c])}</td>`).join("") + "</tr>").join("") + "</table></div>";
}
function heading(text, note = "") { return `<div class="x section-h"><h2>${esc(text)}</h2><span>${esc(note)}</span></div>`; }
function paceNote(boards, every) {
  const all = Object.values(boards);
  const live = all.filter((b) => b.games.some((g) => g.state === "in"));
  const times = (live.length ? live : all).map((b) => b.fetched).filter(Boolean);
  const failed = all.length && all.every((b) => b.error && !b.games.length);
  if (failed) return `<div class="x pace">ESPN didn't answer just now. Trying again in ${every >= 60 ? every / 60 + " minutes" : every + " seconds"}.</div>`;
  const at = times.length ? `${clockTime(new Date(Math.min(...times.map((t) => t.getTime()))), true)} ET` : "not yet";
  let text;
  if (live.length) text = `Live scores from ESPN, updated ${at}. They update on their own every ${every} seconds.`;
  else if (every === PAGE_LIVE) text = `Scores from ESPN, updated ${at}. A game is about to start: scores update on their own every ${every} seconds.`;
  else text = `Scores from ESPN, updated ${at}. They go live on their own when a game starts.`;
  return `<div class="x pace${live.length ? " on" : ""}">${esc(text)}</div>`;
}
function newsHTML(items) {
  return items.map((s) => `<div class="n"><a href="${url(s.url)}" target="_blank" rel="noopener">${esc(s.title)}</a>`
    + `<div>${esc(s.summary)} <span class="cred">(via ${esc(s.source)})</span></div></div>`).join("");
}
/** Every league's panel: live games, latest results, what's next, the latest news. */
function allHTML(cfg, boards, every) {
  const seen = new Set();
  const panels = Object.keys(cfg.leagues).map((name) => {
    const b = boards[name] || { games: [] };
    const [live, done, upcoming] = split(b.games, 4);
    const news = (cfg.news[name] || []).filter((s) => !seen.has(s.url)).slice(0, 3);
    news.forEach((s) => seen.add(s.url));
    const counts = [live.length ? `${live.length} live` : "",
                    (done.length || upcoming.length) ? `${done.length} result${done.length === 1 ? "" : "s"} · ${upcoming.length} coming up` : ""]
      .filter(Boolean).join(" · ");
    const logo = b.logo ? `<span class="lgo">${img(b.logo)}</span>` : "";
    const p = [`<div class="lh">${logo}<b>${esc(name)}</b><span>${esc(counts)}</span></div>`];
    if (live.length) p.push('<div class="k">Live now</div>', ...live.slice(0, 6).map((g) => gameLine(cfg, g)));
    if (done.length) p.push('<div class="k">Latest results</div>', ...done.slice(0, 3).map((g) => gameLine(cfg, g)));
    if (upcoming.length) p.push('<div class="k">Coming up</div>', ...upcoming.slice(0, 3).map((g) => gameLine(cfg, g)));
    if (news.length) p.push('<div class="k">The latest</div>', newsHTML(news));
    if (p.length === 1) p.push(b.error ? '<div class="g"><small>ESPN didn\'t answer for this league just now.</small></div>'
                                       : '<div class="g"><small>Nothing in the last two days or the days ahead.</small></div>');
    return `<div class="x lg">${p.join("")}</div>`;
  });
  return paceNote(boards, every) + `<div class="cols">${panels.join("")}</div>`;
}
/** One league: live now, results and the week ahead. */
function leagueHTML(cfg, name, board, every) {
  const [live, done, upcoming] = split(board.games, 12, 45);
  const logo = board.logo ? `<span class="lgo">${img(board.logo)}</span>` : "";
  let out = `<div class="x banner">${logo}<div><b>${esc(name)}</b><span>${live.length} live · ${done.length} recent results · `
    + `${upcoming.length} games in the week ahead</span></div></div>`;
  let note = paceNote({ [name]: board }, every);
  if (live.length) { out += heading("Live now") + note + live.map((g) => gameCard(cfg, g)).join(""); note = ""; }
  out += heading("Results", "Newest first, with ESPN's recap and the top performers") + note
    + (done.map((g) => gameCard(cfg, g)).join("") || '<div class="x box">No recent results.</div>');
  out += heading("Coming up", "The week ahead, by day (Eastern time)")
    + (byDay(cfg, upcoming) || '<div class="x box">Nothing scheduled in the week ahead.</div>');
  return out;
}

// ---- reading ESPN (browser only) ----------------------------------------------------------------------

async function getJSON(address) {
  const reply = await fetch(address, { credentials: "omit" });
  if (!reply.ok) throw new Error(`ESPN answered ${reply.status}`);
  return reply.json();
}
function rememberLogo(board, data) {
  const logos = (((data.leagues || [{}])[0] || {}).logos) || [];
  if (logos.length && String(logos[0].href || "").startsWith("https://")) board.logo = board.logo || logos[0].href;
}
/** Read a league's games: the current week (weekly leagues), both tours (tennis), or the given days. */
async function readGames(cfg, name, board, days) {
  const lg = cfg.leagues[name];
  if (lg.kind === "tennis") {
    const tours = await Promise.all(["tennis/atp", "tennis/wta"].map((t) => getJSON(`${ESPN.site}${t}/scoreboard`).catch(() => ({}))));
    return tours.flatMap((d) => (d.events || []).flatMap((e) => tennisGames(name, e)));
  }
  const reads = lg.weekly ? [["", `${ESPN.site}${lg.path}/scoreboard`]]
                          : days.map((d) => [d, `${ESPN.site}${lg.path}/scoreboard?dates=${d}`]);
  const results = await Promise.allSettled(reads.map(([, address]) => getJSON(address)));
  if (results.every((r) => r.status === "rejected")) throw new Error("no answer");
  const seen = new Set(), games = [];
  results.forEach((r, i) => {
    if (r.status !== "fulfilled") return;
    rememberLogo(board, r.value);
    for (const e of r.value.events || []) {
      if (seen.has(e.id)) continue;
      seen.add(e.id);
      const g = teamGame(name, lg.kind, e, reads[i][0]);
      if (g) games.push(g);
    }
  });
  return games;
}
function windowDays(now, mode) {
  const [from, to] = WINDOW[mode] || WINDOW.league;
  const out = [];
  for (let d = from; d <= to; d++) out.push(espnDay(now, d));
  return out;
}
/** Bring one league's board up to date: the whole window when due, else only the days with a game on. */
async function update(cfg, name, board, mode, now) {
  const hot = board.games.length ? hotDays(board.games, now) : null;
  const stale = !board.full || (now - board.full) / 1000 >= PAGE_CALM - 5;
  try {
    if (hot && !stale) {
      const fresh = await readGames(cfg, name, board, hot);
      const ids = new Set(fresh.map((g) => g.id));
      board.games = board.games.filter((g) => !hot.includes(g.day) && !ids.has(g.id)).concat(fresh);
    } else if (stale) {
      let days = windowDays(now, mode);
      board.games = await readGames(cfg, name, board, days);
      board.full = now;
      if (mode === "all" && !cfg.leagues[name].weekly && split(board.games, 3)[2].length < 3) {     // a quiet stretch: look further ahead
        const more = [];
        for (let d = WINDOW.all[1] + 1; d <= WINDOW.league[1]; d++) more.push(espnDay(now, d));
        const extra = await readGames(cfg, name, board, more).catch(() => []);
        const ids = new Set(board.games.map((g) => g.id));
        board.games = board.games.concat(extra.filter((g) => !ids.has(g.id)));
      }
    } else {
      return;
    }
    board.fetched = now;
    board.error = false;
  } catch (err) {
    board.error = true;
  }
}

// ---- inside the newspaper: Streamlit's component messages ----------------------------------------------

function send(type, data) {
  if (window.parent && window.parent !== window) window.parent.postMessage(Object.assign({ isStreamlitMessage: true, type }, data || {}), "*");
}
let lastReport = null;
/** Tell the newspaper whether ESPN answered: once per visit, then only when that changes. */
function report(boards) {
  const failed = Object.entries(boards).filter(([, b]) => b.error).map(([name]) => name);
  const now = failed.length ? "fail:" + failed.join(",") : "ok";
  if (now === lastReport) return;
  lastReport = now;
  send("streamlit:setComponentValue", { value: { ok: !failed.length, failed, at: new Date().toISOString() }, dataType: "json" });
}
function keepFrameSized() {
  const fit = () => send("streamlit:setFrameHeight", { height: Math.ceil(document.documentElement.scrollHeight) + 2 });
  if (window.ResizeObserver) new ResizeObserver(fit).observe(document.body);
  fit();
}

async function start(cfg, root) {
  if (cfg.mode === "tables") {
    const lg = cfg.leagues[cfg.league];
    try {
      const tables = standings(cfg.league, lg.kind, await getJSON(`${ESPN.standings}${lg.path}/standings`));
      root.innerHTML = Object.entries(tables).map(([group, rows]) => heading(group) + tableHTML(rows)).join("")
        || '<div class="x box">No table for this league right now.</div>';
      report({ [cfg.league]: { error: false } });
    } catch (err) {
      root.innerHTML = '<div class="x box">ESPN didn\'t send the table just now. It will try again when the page reloads.</div>';
      report({ [cfg.league]: { error: true } });
    }
    return;
  }
  const names = cfg.mode === "all" ? Object.keys(cfg.leagues) : [cfg.league];
  const boards = Object.fromEntries(names.map((n) => [n, { games: [], fetched: null, full: null, error: false, logo: "" }]));
  root.innerHTML = '<div class="x pace">Getting the scores from ESPN…</div>';
  let timer = null;
  const tick = async () => {
    timer = null;
    if (document.hidden) return;                         // picked up again on visibilitychange
    const now = new Date();
    await Promise.all(names.map((n) => update(cfg, n, boards[n], cfg.mode, now)));
    const every = Math.min(...names.map((n) => (boards[n].error && !boards[n].games.length) ? PAGE_LIVE * 2 : refreshEvery(boards[n].games, new Date())));
    root.innerHTML = cfg.mode === "all" ? allHTML(cfg, boards, every) : leagueHTML(cfg, cfg.league, boards[cfg.league], every);
    report(boards);
    timer = setTimeout(tick, every * 1000);
  };
  document.addEventListener("visibilitychange", () => { if (!document.hidden && timer === null) tick(); });
  tick();
}

if (typeof window !== "undefined" && !window.SCORES_TEST) {
  let started = false;
  window.addEventListener("message", (ev) => {
    const d = ev.data || {};
    if (d.type !== "streamlit:render" || started) return;
    started = true;
    const args = d.args || {};
    if (args.css) document.head.insertAdjacentHTML("beforeend", args.css);
    keepFrameSized();
    start(args.config, document.getElementById("scores"));
  });
  send("streamlit:componentReady", { apiVersion: 1 });
}
