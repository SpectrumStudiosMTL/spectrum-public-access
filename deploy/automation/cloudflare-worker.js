// Cloudflare Worker — bridges monday.com to GitHub Actions.
//
// Two independent entry points now live here:
//
//   A. POST /            — monday.com's own webhook, fired whenever
//      an item is created on the board (by its form OR by path B
//      below). Fetches the item, gets a download URL for its file,
//      and dispatches to GitHub.
//
//   B. POST /submit-fish — called directly by the "Create your fish"
//      draw tool. Creates the monday item itself (skipping monday's
//      form UI entirely) and attaches the drawing -- that's it. It
//      deliberately does NOT dispatch to GitHub itself.
//
// Why B doesn't dispatch: create_item ALSO satisfies path A's "item
// created" trigger, so monday fires this same webhook for API-
// created items too, exactly like it does for form submissions. Two
// earlier versions of this file tried to have B dispatch immediately
// AND have A detect and skip the resulting duplicate -- first via a
// KV namespace, then via a marker column read fresh from monday's
// API. Both still raced in real testing: something on monday's own
// side has a brief propagation delay between an item existing and
// its column values being reliably readable, and a fast webhook
// delivery could arrive inside that window. Removing the second
// writer entirely removes the race -- B only ever creates the item;
// A is the only thing that ever dispatches, for every item
// regardless of source, same as it always has.
//
// ── One-time setup ─────────────────────────────────────────────
// In the Cloudflare dashboard, create this Worker, then under
// Settings → Variables add these as ENCRYPTED secrets:
//   MONDAY_API_TOKEN   — from monday.com → Admin → API
//   GITHUB_TOKEN       — a GitHub personal access token with
//                        "repo" scope (Settings → Developer
//                        settings → Fine-grained tokens)
//
// And this as a plain (non-secret) variable:
//   ALLOWED_ORIGIN     — your live site's origin, e.g.
//                        https://your-domain.com (no trailing
//                        slash). Used so only your own site's pages
//                        can call /submit-fish from a browser. Leave
//                        unset during local testing and it falls
//                        back to "*".
//
// Then fill in the placeholders below: your monday board's ID and
// column IDs, and your GitHub repo owner + name.
// ────────────────────────────────────────────────────────────────

const GITHUB_OWNER = "SpectrumStudiosMTL";
const GITHUB_REPO = "spectrum-public-access";

// From the API Playground: { boards { id name } }
const MONDAY_BOARD_ID = 18423129148;

// Creator name isn't a separate column — monday's WorkForm ties its
// built-in "Name" question straight to the item's own title field,
// so it's read/written as the item's `name` directly, no column ID
// needed. Path B below does the same for consistency.

// Find these in monday: API Playground → run
//   query { boards(ids: YOUR_BOARD_ID) { columns { id title } } }
// and match each field's label to its id value below.
const COLUMN_ID_EMAIL = "emailjwi3eyeb";
const COLUMN_ID_FISH_NAME = "short_textix6o91re";
const COLUMN_ID_FILE = "filebqxounrf";
// Optional — leave as-is if you don't have a bio column; bio will
// just stay blank for automated submissions, same as it is today.
const COLUMN_ID_BIO = "";
// The real "Postal Code" column is a Location type, built for the
// form's map-search widget -- it stores real lat/lng coordinates,
// not free text (confirmed against the API: even a bare postal code
// string gets rejected, since monday tries to parse it as
// coordinates). Getting real coordinates from just a typed postal
// code would need a geocoding service, which is more than this
// needs -- instead this writes the raw text into a second, plain
// Text column added just for direct submissions. Not shown to
// anyone reviewing submissions, and separate from the real Postal
// Code column the form itself still fills in normally.
const COLUMN_ID_POSTAL_TEXT = "text_mm5zx6r0";

// ── Keeping track of every fish (2026-12-01) ───────────────────────
// An expired GitHub token (from 18 Nov) and refused paper drawings both
// left fish sitting in monday for weeks with nobody told. Now:
//   - Every fish's "Fish pipeline" status says where it is, with a
//     comment on the item when something went wrong (this file, and
//     monday_status.py in the GitHub jobs).
//   - A fish that has to be cut out by hand (a drawing on paper, a
//     photo, a scan) is "Needs a cut-out". Dropping the clean PNG into
//     the item's "Clean cut-out" column sends it on to GitHub.
//   - Setting the status to "Send again" sends any fish again.
//   - Every morning (the cron in autofish.wrangler.jsonc) a check
//     emails ALERT_EMAIL about anything that needs a person, and warns
//     two weeks before the GitHub token runs out. Mondays, an "all
//     clear" when nothing does, so a quiet inbox means it really is fine.
// The two columns and their webhooks are made by the Worker itself
// (ensureSetup), so the board needs no setting up by hand.
//
// Secrets besides the two above: RESEND_API_KEY (the same key the
// GitHub jobs use) and ALERT_EMAIL (who gets the morning email -- not
// written here because this repo is public). CHECK_KEY, if set, lets
// POST /check run the morning check on demand, without sending.

const STATUS_TITLE = "Fish pipeline";
const CLEAN_TITLE = "Clean cut-out";
const S = {
  sent: "Sent to GitHub",
  review: "Waiting for review",
  live: "Live",
  closed: "Closed",
  cutout: "Needs a cut-out",
  attention: "Needs attention",
  stuck: "Stuck: GitHub",
  again: "Send again",
};
const WORKER_URL = "https://autofish.cameron-d89.workers.dev/";
// Fish pull requests carry their monday item ID from 20 Oct on; older
// items aren't tracked.
const WATCH_FROM = "2026-10-20T00:00:00Z";
// Fish from before this system that never reached GitHub are listed in
// the email, never sent again on their own (some were tests). Newer
// ones are sent again by themselves once GitHub works.
const AUTO_RETRY_FROM = "2026-12-02T00:00:00Z";
const STALE_MS = 2 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const RESEND_PER_CHECK = 4;
const FROM_ADDRESS = "Spectrum Public Access <notifications@productionsspectrum.com>";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/submit-fish") {
      return handleDirectSubmit(request, env);
    }

    // Makes sure the board has its two columns and their webhooks.
    // Changes nothing when they're already there.
    if (url.pathname === "/setup" && request.method === "POST") {
      try {
        return Response.json(await ensureSetup(env));
      } catch (err) {
        return new Response(`Error: ${err.message}`, { status: 500 });
      }
    }

    // The morning check, on demand, as a dry run (nothing written, sent
    // or emailed). Only with the CHECK_KEY secret.
    if (url.pathname === "/check" && request.method === "POST") {
      if (!env.CHECK_KEY || request.headers.get("x-check-key") !== env.CHECK_KEY) {
        return new Response("Not allowed", { status: 403 });
      }
      try {
        return Response.json(await runCheck(env, { dry: true }));
      } catch (err) {
        return new Response(`Error: ${err.message}`, { status: 500 });
      }
    }

    if (request.method !== "POST") {
      return new Response("OK — waiting for monday.com POSTs", { status: 200 });
    }

    let body;
    try {
      body = await request.json();
    } catch (err) {
      console.error("Couldn't parse incoming request as JSON:", err);
      return new Response("OK — ignored non-JSON request", { status: 200 });
    }

    // monday.com sends a one-time "challenge" when you first add
    // the webhook URL — it must be echoed back exactly to confirm
    // the endpoint. No further action needed on this request.
    if (body.challenge) {
      return Response.json({ challenge: body.challenge });
    }

    const itemId = body.event?.pulseId;
    if (!itemId) {
      return new Response("No item ID in payload — ignoring.", { status: 200 });
    }

    // A change to one of the two columns this Worker watches (their
    // webhooks are made by ensureSetup). "Item created" has no columnId.
    const columnId = body.event?.columnId;
    if (columnId) {
      const cols = await getColumns(env);
      if (columnId === cols.clean) {
        return respond(await sendFish(env, itemId, { cols, clean: true }));
      }
      if (columnId === cols.status) {
        // Only "Send again" means anything; every other status change
        // (most of them made by this Worker itself) is ignored.
        if (body.event?.value?.label?.text !== S.again) {
          return new Response("Status change — nothing to do.", { status: 200 });
        }
        return respond(await sendFish(env, itemId, { cols }));
      }
      return new Response("Not a column this Worker watches.", { status: 200 });
    }

    return respond(await sendFish(env, itemId, { waitForFile: true }));
  },

  // The morning check (cron in autofish.wrangler.jsonc).
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      runCheck(env, { dry: false }).catch((err) => console.error("Morning check failed:", err))
    );
  },
};

function respond(result) {
  return new Response(result.message, { status: result.error ? 500 : 200 });
}

// Sends one fish to GitHub: its clean cut-out when there is one, else
// the original file. Says what happened on the item either way.
async function sendFish(env, itemId, { cols, clean = false, waitForFile = false } = {}) {
  const token = env.MONDAY_API_TOKEN;
  try {
    cols = cols || (await getColumns(env));
    const item = await fetchMondayItem(itemId, token);
    if (!item) return { message: "No such item." };
    const creator = item.name; // the item's own title = the WorkForm's "Name" answer
    const email = getColumnText(item, COLUMN_ID_EMAIL);
    const fishName = getColumnText(item, COLUMN_ID_FISH_NAME);
    const bio = COLUMN_ID_BIO ? getColumnText(item, COLUMN_ID_BIO) : "";

    // A clean cut-out, once someone has dropped one in, always wins.
    const cleanAsset = cols.clean ? getFileAsset(item, cols.clean) : null;
    if (clean && !cleanAsset) return { message: "Clean cut-out was emptied — nothing to send." };
    let asset = cleanAsset || getFileAsset(item, COLUMN_ID_FILE);
    const usingClean = !!cleanAsset;

    // /submit-fish creates the item and attaches its file as two
    // separate, sequential API calls -- monday's own "item
    // created" automation can fire this same webhook the instant
    // the first one succeeds, which measured in testing arrives
    // here about a second later, often before the second call has
    // finished. A few short retries covers that ordinary gap
    // instead of treating it as "no file was ever attached."
    for (let attempt = 0; waitForFile && !asset && attempt < 5; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const retryItem = await fetchMondayItem(itemId, token);
      asset = getFileAsset(retryItem, COLUMN_ID_FILE);
    }

    if (!asset) {
      await setStatus(env, cols, itemId, S.attention, "This submission has no file attached, so there's nothing to put in the pond. If the file turns up, add it to the File column and set Fish pipeline to Send again.");
      return { message: "No file attached to this submission — skipping." };
    }
    if (!email) {
      // add_fish.py needs an email to hash into creatorId.
      await setStatus(env, cols, itemId, S.attention, "This submission has no email, which the pond needs to group a person's fish. Add their email to the item and set Fish pipeline to Send again.");
      return { message: "No email found on this submission — skipping." };
    }

    const downloadUrl = await fetchAssetDownloadUrl(asset.id, token);

    // item_id travels to GitHub (and from there, into the PR body --
    // see add-fish.yml) so the merge-triggered notification workflow
    // can look the email back up from monday.com right when it's
    // needed, instead of needing the raw address to sit in any
    // public git artifact (PR body/title, commit, branch name) in
    // the meantime -- this repo is public.
    try {
      await triggerGithubAction(
        { file_url: downloadUrl, creator, email, name: fishName, bio, item_id: String(itemId), clean: usingClean ? "true" : "" },
        env.GITHUB_TOKEN
      );
    } catch (err) {
      await setStatus(env, cols, itemId, S.stuck, `GitHub refused to take this fish (${err.message.slice(0, 200)}). Usually the Worker's GitHub token has run out; the morning email has the steps. Once GitHub works, this fish is sent again by itself.`);
      throw err;
    }

    await setStatus(env, cols, itemId, S.sent, usingClean ? "The clean cut-out was sent to GitHub. A pull request opens in a minute or two." : "");
    return { message: "Dispatched to GitHub Actions." };
  } catch (err) {
    // Logged in the Cloudflare dashboard under this Worker's logs
    console.error("Fish webhook failed:", err);
    return { error: true, message: `Error: ${err.message}` };
  }
}

// ── The two columns, their webhooks, and the status ──────────────────

async function getColumns(env) {
  const data = await mondayGraphQL(
    `query ($b: [ID!]) { boards(ids: $b) { columns { id title } } }`,
    env.MONDAY_API_TOKEN,
    { b: [String(MONDAY_BOARD_ID)] }
  );
  const columns = data.data.boards[0].columns;
  const find = (title) => columns.find((c) => c.title === title)?.id || null;
  return { status: find(STATUS_TITLE), clean: find(CLEAN_TITLE) };
}

async function ensureSetup(env) {
  const token = env.MONDAY_API_TOKEN;
  const made = [];
  let cols = await getColumns(env);
  for (const [key, title, type] of [["status", STATUS_TITLE, "status"], ["clean", CLEAN_TITLE, "file"]]) {
    if (cols[key]) continue;
    await mondayGraphQL(
      `mutation ($b: ID!, $t: String!) { create_column(board_id: $b, title: $t, column_type: ${type}) { id } }`,
      token,
      { b: String(MONDAY_BOARD_ID), t: title }
    );
    made.push(`column: ${title}`);
  }
  if (made.length) cols = await getColumns(env);

  const hooks = (
    await mondayGraphQL(`query ($b: ID!) { webhooks(board_id: $b) { id event config } }`, token, { b: String(MONDAY_BOARD_ID) })
  ).data.webhooks;
  for (const colId of [cols.clean, cols.status]) {
    const has = hooks.some((h) => h.event === "change_specific_column_value" && String(h.config || "").includes(colId));
    if (has) continue;
    await mondayGraphQL(
      `mutation ($b: ID!, $u: String!, $c: JSON) { create_webhook(board_id: $b, url: $u, event: change_specific_column_value, config: $c) { id } }`,
      token,
      { b: String(MONDAY_BOARD_ID), u: WORKER_URL, c: JSON.stringify({ columnId: colId }) }
    );
    made.push(`webhook: ${colId}`);
  }
  return { cols, made };
}

// Never throws: a status note must not stop a fish.
async function setStatus(env, cols, itemId, label, comment) {
  try {
    if (!cols.status) return;
    await mondayGraphQL(
      `mutation ($b: ID!, $i: ID!, $c: String!, $v: String!) { change_simple_column_value(board_id: $b, item_id: $i, column_id: $c, value: $v, create_labels_if_missing: true) { id } }`,
      env.MONDAY_API_TOKEN,
      { b: String(MONDAY_BOARD_ID), i: String(itemId), c: cols.status, v: label }
    );
    if (comment) {
      await mondayGraphQL(`mutation ($i: ID!, $t: String!) { create_update(item_id: $i, body: $t) { id } }`, env.MONDAY_API_TOKEN, {
        i: String(itemId),
        t: comment,
      });
    }
  } catch (err) {
    console.error(`Couldn't set item ${itemId} to ${label}:`, err);
  }
}

// ── The morning check ───────────────────────────────────────────────

async function runCheck(env, { dry }) {
  const problems = [];
  const lists = { review: [], cutout: [], attention: [], stuck: [], old: [], resent: [] };

  let cols = null;
  try {
    cols = dry ? await getColumns(env) : (await ensureSetup(env)).cols;
  } catch (err) {
    problems.push(`The Worker couldn't reach monday.com (${err.message.slice(0, 200)}). Its monday token (MONDAY_API_TOKEN in the autofish Worker) may have been changed or removed.`);
  }

  const gh = await checkGithub(env);
  if (gh.problem) problems.push(gh.problem);

  if (cols) {
    const prs = await fishPullRequests(env, gh.ok);
    const items = await boardItems(env, cols);
    const changes = [];
    let budget = RESEND_PER_CHECK;
    const now = Date.now();

    for (const it of items) {
      const pr = prs.get(it.id);
      if (pr) {
        const want = pr.merged ? S.live : pr.open ? S.review : S.closed;
        // A closed (rejected) PR doesn't overrule a later cut-out or resend.
        const mayChange = want !== S.closed || ["", S.sent, S.review].includes(it.status);
        if (mayChange && it.status !== want && it.status !== S.again) changes.push([it.id, want]);
        if (pr.open) lists.review.push({ ...it, pr: pr.url });
        continue;
      }
      if (it.status === S.cutout) lists.cutout.push(it);
      else if (it.status === S.attention) lists.attention.push(it);
      else if (it.status === S.live || it.status === S.closed) continue;
      else if (it.status === S.stuck || it.status === S.again || now - it.created > STALE_MS) {
        // Sent again by itself if this system has handled it before, or
        // it's new since this system started; older ones are listed.
        const auto = it.status !== "" || it.created >= Date.parse(AUTO_RETRY_FROM);
        if (!auto) lists.old.push(it);
        else if (gh.ok && budget > 0 && !dry) {
          budget--;
          const r = await sendFish(env, it.id, { cols });
          lists.resent.push({ ...it, result: r.message });
        } else lists.stuck.push(it);
      }
    }
    if (!dry && changes.length) await setStatuses(env, cols, changes);
  }

  const summary = {
    problems,
    counts: Object.fromEntries(Object.entries(lists).map(([k, v]) => [k, v.length])),
    lists: Object.fromEntries(Object.entries(lists).map(([k, v]) => [k, v.map((i) => `${i.name}${i.fish ? ` (${i.fish})` : ""} #${i.id}`)])),
  };
  if (!dry) summary.email = await sendMorningEmail(env, problems, lists);
  return summary;
}

async function checkGithub(env) {
  try {
    const resp = await fetch(`https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}`, {
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${env.GITHUB_TOKEN}`, "User-Agent": "feeling-fishy-worker" },
    });
    const steps =
      "Make a new fine-grained token on github.com (Settings > Developer settings > Personal access tokens > Fine-grained tokens) with access to spectrum-public-access and Contents: Read and write, then put it in the autofish Worker as GITHUB_TOKEN. Fish waiting on GitHub are then sent again by themselves the next morning.";
    if (resp.status === 401) {
      return { ok: false, problem: `GitHub turned down the Worker's token: it has probably run out, so no new fish can reach GitHub. ${steps}` };
    }
    if (!resp.ok) return { ok: false, problem: `GitHub answered the Worker with an error (${resp.status}). If it says the same tomorrow, check the token. ${steps}` };
    // Fine-grained tokens report their own end date.
    const ends = resp.headers.get("github-authentication-token-expiration");
    if (ends) {
      const when = Date.parse(ends.replace(" UTC", "Z").replace(" ", "T"));
      const days = Math.floor((when - Date.now()) / DAY_MS);
      if (!Number.isNaN(when) && days <= 14) {
        return { ok: true, problem: `The Worker's GitHub token runs out on ${ends.slice(0, 10)} (in ${days} day${days === 1 ? "" : "s"}). Make a new one before then. ${steps}` };
      }
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, problem: `The Worker couldn't reach GitHub (${err.message}).` };
  }
}

// Newest first, so a fish sent twice is judged by its latest PR.
async function fishPullRequests(env, useToken) {
  const map = new Map();
  for (let page = 1; page <= 3; page++) {
    const resp = await fetch(`https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/pulls?state=all&per_page=100&page=${page}`, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "feeling-fishy-worker",
        ...(useToken ? { Authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}),
      },
    });
    if (!resp.ok) break;
    const prs = await resp.json();
    for (const pr of prs) {
      if (!pr.head?.ref?.startsWith("fish-submission/")) continue;
      const m = /monday-item-id:\s*(\d+)/.exec(pr.body || "");
      if (m && !map.has(m[1])) map.set(m[1], { open: pr.state === "open", merged: !!pr.merged_at, url: pr.html_url });
    }
    if (prs.length < 100) break;
  }
  return map;
}

async function boardItems(env, cols) {
  const fields = `id name created_at url column_values(ids: $c) { id text } updates(limit: 1) { text_body }`;
  const ids = [cols.status, COLUMN_ID_FISH_NAME].filter(Boolean);
  const out = [];
  let data = await mondayGraphQL(
    `query ($b: [ID!], $c: [String!]) { boards(ids: $b) { items_page(limit: 200) { cursor items { ${fields} } } } }`,
    env.MONDAY_API_TOKEN,
    { b: [String(MONDAY_BOARD_ID)], c: ids }
  );
  let page = data.data.boards[0].items_page;
  for (let n = 0; n < 5; n++) {
    out.push(...page.items);
    if (!page.cursor) break;
    data = await mondayGraphQL(`query ($cur: String!, $c: [String!]) { next_items_page(limit: 200, cursor: $cur) { cursor items { ${fields} } } }`, env.MONDAY_API_TOKEN, {
      cur: page.cursor,
      c: ids,
    });
    page = data.data.next_items_page;
  }
  const since = Date.parse(WATCH_FROM);
  return out
    .map((i) => ({
      id: String(i.id),
      name: i.name,
      url: i.url,
      created: Date.parse(i.created_at),
      status: i.column_values.find((c) => c.id === cols.status)?.text || "",
      fish: i.column_values.find((c) => c.id === COLUMN_ID_FISH_NAME)?.text || "",
      note: i.updates?.[0]?.text_body || "",
    }))
    .filter((i) => i.created >= since);
}

// All the morning's status changes in one request, 25 at a time.
async function setStatuses(env, cols, changes) {
  for (let i = 0; i < changes.length; i += 25) {
    const part = changes.slice(i, i + 25);
    const body = part
      .map(([id, label], n) => `m${n}: change_simple_column_value(board_id: ${MONDAY_BOARD_ID}, item_id: ${Number(id)}, column_id: ${JSON.stringify(cols.status)}, value: ${JSON.stringify(label)}, create_labels_if_missing: true) { id }`)
      .join("\n");
    try {
      await mondayGraphQL(`mutation {\n${body}\n}`, env.MONDAY_API_TOKEN);
    } catch (err) {
      console.error("Couldn't update statuses:", err);
    }
  }
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

async function sendMorningEmail(env, problems, lists) {
  const needs = problems.length + lists.review.length + lists.cutout.length + lists.attention.length + lists.stuck.length + lists.old.length;
  const monday = new Date().getUTCDay() === 1;
  if (!needs && !lists.resent.length && !monday) return "nothing to send";
  if (!env.RESEND_API_KEY || !env.ALERT_EMAIL) {
    console.error("RESEND_API_KEY or ALERT_EMAIL isn't set: no morning email.");
    return "not set up";
  }

  const link = (i) => `<a href="${esc(i.url)}">${esc(i.name)}${i.fish ? ` (${esc(i.fish)})` : ""}</a>`;
  const section = (title, intro, items, extra = () => "") =>
    items.length
      ? `<h3 style="margin:24px 0 6px">${title}</h3>${intro ? `<p style="margin:0 0 8px">${intro}</p>` : ""}<ul>${items.map((i) => `<li>${link(i)}${extra(i)}</li>`).join("")}</ul>`
      : "";
  const html = [
    `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#121a35;max-width:640px">`,
    problems.length ? `<h3 style="margin:0 0 6px;color:#b3261e">Fix this first</h3><ul>${problems.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>` : "",
    section(
      "Cut these out",
      "Open the fish in monday, download the original from its File column, cut the fish out, and drop the clean transparent PNG into its <b>Clean cut-out</b> column. A pull request opens by itself.",
      lists.cutout
    ),
    section("Ready for your review on GitHub", "Merge to put it in the pond, or close it to turn it down.", lists.review, (i) => ` &middot; <a href="${esc(i.pr)}">pull request</a>`),
    section("Needs a look", "", lists.attention, (i) => (i.note ? `<br><span style="color:#555">${esc(i.note.slice(0, 300))}</span>` : "")),
    section("Waiting for GitHub", "These go by themselves once GitHub takes fish again.", lists.stuck),
    section(
      "Never reached GitHub (from before this check)",
      "If one should go in the pond, set its <b>Fish pipeline</b> status to <b>Send again</b>. If it's a drawing on paper, drop the clean PNG into <b>Clean cut-out</b> instead.",
      lists.old
    ),
    section("Sent again this morning", "", lists.resent, (i) => ` &middot; ${esc(i.result)}`),
    needs || lists.resent.length ? "" : `<p>All clear: every fish is in the pond, turned down, or on its way. This note comes on Mondays so you know the check is still running.</p>`,
    `<p style="color:#777;font-size:13px;margin-top:28px">The Feeling Fishy morning check (the autofish Worker).</p></div>`,
  ].join("");

  const subject = needs
    ? `Feeling Fishy: ${needs} thing${needs === 1 ? "" : "s"} need${needs === 1 ? "s" : ""} you`
    : lists.resent.length
      ? `Feeling Fishy: ${lists.resent.length} fish sent again`
      : "Feeling Fishy: all clear";
  const resp = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: FROM_ADDRESS, to: [env.ALERT_EMAIL], subject, html }),
  });
  if (!resp.ok) {
    console.error("Morning email failed:", resp.status, await resp.text());
    return `email failed (${resp.status})`;
  }
  return `sent: ${subject}`;
}

// ── Path B: direct submission from the draw tool ──────────────────

function corsHeaders(env) {
  return {
    "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

async function handleDirectSubmit(request, env) {
  const cors = corsHeaders(env);

  // Browsers preflight a cross-origin request whenever it isn't a
  // "simple" one; a plain multipart/form-data POST with no custom
  // headers usually skips this, but handling it costs nothing and
  // covers browsers/setups that send it anyway.
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: cors });
  }
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: cors });
  }

  let form;
  try {
    form = await request.formData();
  } catch (err) {
    return new Response("Couldn't parse form data", { status: 400, headers: cors });
  }

  const creator = (form.get("creator") || "").toString().trim();
  const email = (form.get("email") || "").toString().trim();
  const fishName = (form.get("name") || "").toString().trim();
  const bio = (form.get("bio") || "").toString().trim();
  const postalCode = (form.get("postalCode") || "").toString().trim();
  const file = form.get("file");

  if (!creator || !email) {
    return new Response("Missing creator name or email.", { status: 400, headers: cors });
  }
  // A plain string here means no file was actually attached (form
  // fields with no matching File come back as strings, not File
  // objects) -- reject early instead of letting monday's API fail
  // less clearly further down.
  if (!file || typeof file === "string") {
    return new Response("Missing fish file.", { status: 400, headers: cors });
  }

  try {
    const itemId = await createMondayItem({ creator, email, fishName, bio, postalCode }, env.MONDAY_API_TOKEN);
    // Deliberately stops here -- no download URL fetch, no GitHub
    // dispatch. monday's own "item created" automation does that,
    // same as it does for a real form submission. See the top-of-
    // file comment for why this path doesn't also dispatch itself.
    await uploadFileToColumn(itemId, file, env.MONDAY_API_TOKEN);

    return Response.json({ ok: true }, { headers: cors });
  } catch (err) {
    console.error("Direct fish submission failed:", err);
    return new Response(`Error: ${err.message}`, { status: 500, headers: cors });
  }
}

// board_id/item_name/column_values go through GraphQL variables
// here rather than being spliced into the query string -- unlike
// the numeric IDs interpolated elsewhere in this file, creator/
// email/fishName/bio are arbitrary visitor-typed text, and a stray
// quote in someone's name could otherwise break out of the query.
async function createMondayItem({ creator, email, fishName, bio, postalCode }, token) {
  const columnValues = {};
  if (email) columnValues[COLUMN_ID_EMAIL] = { email, text: email };
  if (fishName) columnValues[COLUMN_ID_FISH_NAME] = fishName;
  if (bio && COLUMN_ID_BIO) columnValues[COLUMN_ID_BIO] = bio;
  if (postalCode) columnValues[COLUMN_ID_POSTAL_TEXT] = postalCode;

  const query = `mutation ($boardId: ID!, $itemName: String!, $columnValues: JSON!) {
    create_item(board_id: $boardId, item_name: $itemName, column_values: $columnValues) {
      id
    }
  }`;
  const data = await mondayGraphQL(query, token, {
    boardId: MONDAY_BOARD_ID,
    itemName: creator,
    columnValues: JSON.stringify(columnValues),
  });
  return data.data.create_item.id;
}

// File uploads are the one part of monday's API that isn't plain
// JSON -- multipart/form-data to a separate endpoint, same shape
// verified manually against the API before this was written.
async function uploadFileToColumn(itemId, fileBlob, token) {
  const form = new FormData();
  form.append(
    "query",
    `mutation ($file: File!) { add_file_to_column (item_id: ${itemId}, column_id: "${COLUMN_ID_FILE}", file: $file) { id } }`
  );
  form.append("variables[file]", fileBlob, fileBlob.name || "fish.png");
  const resp = await fetch("https://api.monday.com/v2/file", {
    method: "POST",
    headers: { Authorization: token },
    body: form,
  });
  const data = await resp.json();
  if (data.errors) {
    throw new Error("monday.com file upload error: " + JSON.stringify(data.errors));
  }
  return data.data.add_file_to_column.id; // an asset id, same as getFileAsset() returns below
}

// ── Shared by both paths ───────────────────────────────────────────

async function mondayGraphQL(query, token, variables) {
  const resp = await fetch("https://api.monday.com/v2", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": token,
    },
    body: JSON.stringify(variables ? { query, variables } : { query }),
  });
  const data = await resp.json();
  if (data.errors) {
    throw new Error("monday.com API error: " + JSON.stringify(data.errors));
  }
  return data;
}

async function fetchMondayItem(itemId, token) {
  const query = `query {
    items(ids: [${itemId}]) {
      name
      column_values {
        id
        text
        value
      }
    }
  }`;
  const data = await mondayGraphQL(query, token);
  return data.data.items[0];
}

function getColumnText(item, columnId) {
  const col = item.column_values.find((c) => c.id === columnId);
  return col ? col.text : "";
}

function getFileAsset(item, columnId) {
  const col = item.column_values.find((c) => c.id === columnId);
  if (!col || !col.value) return null;
  const parsed = JSON.parse(col.value);
  const file = parsed.files?.[0];
  return file ? { id: file.assetId } : null;
}

async function fetchAssetDownloadUrl(assetId, token) {
  const query = `query {
    assets(ids: [${assetId}]) {
      public_url
    }
  }`;
  const data = await mondayGraphQL(query, token);
  return data.data.assets[0].public_url;
}

async function triggerGithubAction(payload, token) {
  const resp = await fetch(
    `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/dispatches`,
    {
      method: "POST",
      headers: {
        "Accept": "application/vnd.github+json",
        "Authorization": `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": "feeling-fishy-worker",
      },
      body: JSON.stringify({
        event_type: "new-fish",
        client_payload: payload,
      }),
    }
  );
  if (!resp.ok) {
    throw new Error(`GitHub dispatch failed: ${resp.status} ${await resp.text()}`);
  }
}
